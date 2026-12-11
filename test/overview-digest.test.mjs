import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OWN_HOST_IDS } from '../studio/core/dom.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test('overview-digest: Workspace Hygiene v2 zero-DOM defaults, badge===rows invariant, narrow-sidebar CSS & scoped interactive actions', async () => {
  const { CARD_ID, createOverviewDigestRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'overview-digest.mjs')).href
  );
  const { renderL2Workspace } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'settings', 'views.mjs')).href
  );
  const { DEFAULT_STUDIO_PREFS } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'shared', 'prefs-schema.mjs')).href
  );
  const { JSDOM } = await import('jsdom');

  assert.equal(CARD_ID, 'agy-ov-digest-card');
  assert.equal(OWN_HOST_IDS.has('agy-ov-digest-card'), true);

  const digestSrc = readFileSync(path.join(REPO, 'studio', 'modules', 'overview-digest.mjs'), 'utf8');
  assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(digestSrc), false);
  const usageCss = readFileSync(path.join(REPO, 'studio', 'styles', 'overview-usage.css'), 'utf8');
  assert.equal(usageCss.includes(':has('), false);
  assert.equal(/backdrop-filter/i.test(usageCss), false);
  assert.equal(/\.agy-digest-val\b[^}]*flex-shrink\s*:\s*0/s.test(usageCss), false, 'no .agy-digest-val with flex-shrink: 0');
  assert.equal(usageCss.includes('.agy-digest-val'), false);
  assert.match(usageCss, /#ag-claude-ov-sections #agy-ov-digest-card/);

  const wsDom = new JSDOM('<!doctype html><html><body></body></html>');
  const wsDoc = wsDom.window.document;
  try {
    const wsEnHost = wsDoc.createElement('div');
    wsEnHost.appendChild(renderL2Workspace({ ...DEFAULT_STUDIO_PREFS, maintenanceDigestEnabled: true }, { modules: {} }, { state: {}, L: (_z, e) => e, doc: wsDoc }));
    assert.ok(wsEnHost.querySelector('[data-ms-key="maintenanceDigestEnabled"]'));
    assert.match(wsEnHost.textContent || '', /Overview Workspace Hygiene/);

    const wsZhHost = wsDoc.createElement('div');
    wsZhHost.appendChild(renderL2Workspace({ ...DEFAULT_STUDIO_PREFS, maintenanceDigestEnabled: false }, { modules: {} }, { state: {}, L: (z) => z, doc: wsDoc }));
    assert.match(wsZhHost.textContent || '', /Overview 工作区整理/);
  } finally {
    wsDom.window.close();
  }

  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div class="agy-composer-footer"><div id="composer-keep">keep</div></div>
      <div data-testid="overview-panel">
        <div id="ag-claude-ov-sections">
          <section id="agy-ov-usage-card"></section>
          <section data-ov-card="quota"></section>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/chat-digest-1' }
  );
  const keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });

  const makePrefs = (enabled = true) => {
    let val = enabled;
    const subs = new Set();
    return {
      get: () => ({ maintenanceDigestEnabled: val }),
      subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
      setEnabled: (next) => { val = next; for (const fn of subs) fn({ maintenanceDigestEnabled: val }); },
    };
  };

  try {
    const doc = dom.window.document;
    const sections = doc.getElementById('ag-claude-ov-sections');
    const composerHtmlBefore = doc.querySelector('.agy-composer-footer').innerHTML;

    // 1. Disabled -> 0 DOM and no RPC call
    let rpcCalls = [];
    dom.window.__agProjectCall = async (act, payload) => {
      rpcCalls.push({ act, payload });
      return { ok: true, enabled: true, snoozed: false, actionableCount: 0 };
    };
    const disabledPrefs = makePrefs(false);
    const rtDisabled = createOverviewDigestRuntime({ studioPrefs: disabledPrefs });
    rtDisabled.sync();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(doc.getElementById(CARD_ID), null);
    assert.equal(rpcCalls.length, 0);
    rtDisabled.dispose();

    // 2. Snoozed & empty scoped items (even with passive releaseRadar/guardFriction/correctionPairCount) -> 0 DOM
    for (const payload of [
      {
        ok: true, enabled: true, snoozed: false, actionableCount: 0,
        scoped: { actionableCount: 0, ruleHealth: [], orphanWorktrees: [], staleChats: [] },
        releaseRadar: [{ repoRoot: '/repo-alpha', unreleasedCount: 4, openPrs: [{ number: 88, title: 'NOISE_PR' }] }],
        guardFriction: { zombieCronDenies: 3, recentBursts: [{ ruleId: 'NOISE_BURST', count: 5 }] },
        learnRadar: [{ repoRoot: '/repo-alpha', correctionPairCount: 6, structuralRotCount: 0 }],
        otherWorkspaces: { repoCount: 1, itemCount: 3, repos: [{ projectId: 'proj-b', projectName: 'Beta', itemCount: 3 }] },
      },
      {
        ok: true, enabled: true, snoozed: true, snoozedUntilMs: Date.now() + 86_400_000,
        scoped: { actionableCount: 1, ruleHealth: [], orphanWorktrees: [], staleChats: [{ cid: 'c1', title: 'Old' }] },
      },
    ]) {
      dom.window.__agProjectCall = async () => payload;
      const rtEmpty = createOverviewDigestRuntime({ studioPrefs: makePrefs(true) });
      rtEmpty.sync();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(doc.getElementById(CARD_ID), null);
      rtEmpty.dispose();
    }

    // 3. Actionable scoped digest -> Pure-DOM card mounted right after #agy-ov-usage-card + full v2 actions
    rpcCalls = [];
    const openedChats = [];
    const openedProjects = [];
    const launched = [];
    const rendererArchived = [];
    let digestState = {
      ok: true,
      enabled: true,
      snoozed: false,
      generatedAtMs: 1000,
      mode: 'repo',
      activeRepoRoot: '/repo-alpha',
      activeProjectId: 'proj-alpha',
      activeProjectName: 'AlphaRepo',
      actionableCount: 4,
      scoped: {
        actionableCount: 4,
        ruleHealth: [
          {
            fingerprint: 'rot:111111111111',
            doc: 'AGENTS.md',
            line: 12,
            target: 'src/deleted.mjs',
            repoRoot: '/repo-alpha',
            projectId: 'proj-alpha',
            projectName: 'AlphaRepo',
          },
        ],
        orphanWorktrees: [
          {
            fingerprint: 'wt:222222222222',
            repoRoot: '/repo-alpha',
            worktreePath: '/repo-alpha-wt/old',
            branch: 'feat/x',
            mergeKind: 'squash',
          },
        ],
        staleChats: [
          { fingerprint: 'chat:stale-1', cid: 'stale-1', title: 'Merged chat one', reason: 'merged', branch: 'feat/x', ageDays: 5, repoRoot: '/repo-alpha' },
          { fingerprint: 'chat:stale-2', cid: 'stale-2', title: 'Stale chat two', reason: 'stale', ageDays: 18, repoRoot: '/repo-alpha' },
        ],
      },
      // Passive/regex payloads MUST NOT render or inflate badge
      releaseRadar: [{ repoRoot: '/repo-alpha', projectName: 'AlphaRepo', unreleasedCount: 3, commitsSinceTag: 3, latestTag: 'v1.0.0', openPrs: [{ number: 12, title: 'HIDDEN_PR_TITLE' }] }],
      guardFriction: { zombieCronDenies: 4, recentBursts: [{ ruleId: 'HIDDEN_BURST_RULE', count: 5, tool: 'run_command' }] },
      learnRadar: [{ repoRoot: '/repo-alpha', projectName: 'AlphaRepo', projectId: 'proj-alpha', correctionPairCount: 9, structuralRotCount: 1 }],
      otherWorkspaces: {
        repoCount: 2,
        itemCount: 5,
        repos: [
          { projectId: 'proj-beta', projectName: 'BetaRepo', repoRoot: '/repo-beta', itemCount: 3 },
          { projectId: 'proj-gamma', projectName: 'GammaRepo', repoRoot: '/repo-gamma', itemCount: 2 },
        ],
      },
      undoReceipt: null,
    };

    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: () => ({
        cid: 'chat-digest-1',
        repoRoot: '/repo-alpha',
        projectId: 'proj-alpha',
        projectName: 'AlphaRepo',
      }),
      getActiveConversationId: () => 'chat-digest-1',
      openConversationFromProject: (cid) => { openedChats.push(cid); },
      openProjectById: (pid) => { openedProjects.push(pid); },
      archiveConversation: async (cid, archived) => {
        rendererArchived.push({ cid, archived });
        return true;
      },
      launchMilestoneHandoffChat: async (args) => {
        launched.push(args);
        return { ok: true, newConversationId: 'conv-learn-1' };
      },
    };

    dom.window.__agProjectCall = async (act, payload) => {
      rpcCalls.push({ act, payload });
      if (act === 'maintenance.digest.get' || act === 'getMaintenanceDigest') return digestState;
      if (act === 'maintenance.digest.refresh' || act === 'refreshMaintenanceDigest') return digestState;
      if (act === 'host.file.reveal' || act === 'revealFile') return { ok: true };
      if ((act === 'maintenance.conversations.archive' || act === 'archiveStaleConversations') && payload?.dryRun === true) {
        return { ok: true, dryRun: true, candidates: payload.cids, archived: [], skipped: [] };
      }
      if (act === 'maintenance.receipt.record' || act === 'recordMaintenanceArchiveReceipt') {
        if (payload?.mode === 'archive') {
          const archivedSet = new Set(payload.cids || []);
          const nextChats = digestState.scoped.staleChats.filter((c) => !archivedSet.has(c.cid));
          digestState = {
            ...digestState,
            scoped: { ...digestState.scoped, staleChats: nextChats },
            undoReceipt: { id: 'rcpt-1', repoRoot: '/repo-alpha', archivedIds: [...archivedSet], titles: payload.titles || {}, expiresAtMs: Date.now() + 86_400_000 },
          };
          return { ok: true, mode: 'archive', undoReceipt: digestState.undoReceipt };
        }
        if (payload?.mode === 'unarchive') {
          digestState = { ...digestState, undoReceipt: null };
          return { ok: true, mode: 'unarchive', remainingReceipts: 0 };
        }
      }
      if (act === 'maintenance.worktree.remove' || act === 'removeOrphanWorktree') {
        const nextWts = digestState.scoped.orphanWorktrees.filter((w) => w.worktreePath !== payload.worktreePath);
        digestState = { ...digestState, scoped: { ...digestState.scoped, orphanWorktrees: nextWts } };
        return { ok: true, removedPath: payload.worktreePath, branch: payload.branch, branchKept: true, digest: digestState };
      }
      if (act === 'maintenance.item.dismiss' || act === 'dismissMaintenanceItem') {
        const fp = payload?.fingerprint;
        digestState = {
          ...digestState,
          scoped: {
            ...digestState.scoped,
            ruleHealth: digestState.scoped.ruleHealth.filter((r) => r.fingerprint !== fp),
            orphanWorktrees: digestState.scoped.orphanWorktrees.filter((w) => w.fingerprint !== fp),
            staleChats: digestState.scoped.staleChats.filter((c) => c.fingerprint !== fp),
          },
        };
        return { ok: true, fingerprint: fp, dismissed: true, digest: digestState };
      }
      if (act === 'project.learnPack.build' || act === 'buildLearnPack') {
        return { ok: true, empty: false, packId: 'pk-1', prompt: '[agy-learn-pack:v1] Distill', nextWatermarkMs: 2000, targetHashes: { a: '1' } };
      }
      if (act === 'project.learnSession.record' || act === 'recordLearnPackSession') return { ok: true };
      return { ok: false };
    };

    const prefs = makePrefs(true);
    const rt = createOverviewDigestRuntime({ studioPrefs: prefs });
    rt.sync();
    await new Promise((r) => setTimeout(r, 25));

    const card = doc.getElementById(CARD_ID);
    assert.ok(card, 'mounts #agy-ov-digest-card when scoped items > 0');
    assert.equal(card.getAttribute('data-maga-own'), '1');
    assert.equal(doc.getElementById('agy-ov-usage-card').nextElementSibling, card, 'anchors immediately after #agy-ov-usage-card');
    assert.equal(doc.querySelector('.agy-composer-footer').innerHTML, composerHtmlBefore, 'zero composer DOM touched');

    // Strict Badge === Rendered Non-Dismissed Rows invariant
    assert.equal(
      card.querySelectorAll('[data-agy-digest-item="1"]').length,
      Number(card.querySelector('.agy-digest-count')?.textContent),
      'header badge MUST strictly equal rendered non-dismissed rows'
    );
    assert.equal(card.querySelector('.agy-digest-count')?.textContent, '4');

    // Zero global snooze button & zero passive/regex noise rendered
    assert.equal(card.querySelector('[data-agy-digest-action="snooze"]'), null, 'no global snooze button in v2');
    const cardText = card.textContent || '';
    assert.equal(cardText.includes('HIDDEN_PR_TITLE'), false, 'releaseRadar must not render');
    assert.equal(cardText.includes('HIDDEN_BURST_RULE'), false, 'guardFriction must not render');
    assert.equal(cardText.includes('correctionPairCount'), false);

    // Reveal rule -> calls host.file.reveal with exact doc path & dirPath
    card.querySelector('[data-agy-digest-action="reveal-rule"]').click();
    await new Promise((r) => setTimeout(r, 15));
    const revealCall = rpcCalls.find((c) => c.act === 'host.file.reveal' || c.act === 'revealFile');
    assert.ok(revealCall, 'reveal-rule calls host.file.reveal');
    assert.equal(revealCall.payload.targetPath, '/repo-alpha/AGENTS.md');
    assert.equal(revealCall.payload.dirPath, '/repo-alpha');

    // Distill button explicitly names AlphaRepo and targets THIS repo
    const distillBtn = card.querySelector('[data-agy-digest-action="distill"]');
    assert.match(distillBtn?.textContent || '', /Distill Rules for AlphaRepo/);
    distillBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    const buildCall = rpcCalls.find((c) => c.act === 'project.learnPack.build' || c.act === 'buildLearnPack');
    assert.ok(buildCall, 'distill calls project.learnPack.build');
    assert.equal(buildCall.payload.projectId, 'proj-alpha');
    assert.equal(buildCall.payload.dirPath, '/repo-alpha');
    assert.equal(launched.length, 1);
    assert.equal(launched[0].repoRoot, '/repo-alpha');
    assert.equal(launched[0].matchToken, '[agy-learn-pack:v1]');
    assert.ok(rpcCalls.some((c) => (c.act === 'project.learnSession.record' || c.act === 'recordLearnPackSession') && c.payload.cid === 'conv-learn-1'));

    // Click-to-open chat -> calls openConversationFromProject
    card.querySelector('[data-agy-digest-action="open-chat"][data-cid="stale-1"]').click();
    assert.deepEqual(openedChats, ['stale-1']);

    // Checkbox unchecking excludes stale-2 from archive & updates count label
    const chk2 = card.querySelector('[data-agy-digest-check="stale-2"]');
    assert.equal(chk2.checked, true);
    chk2.checked = false;
    chk2.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.match(card.querySelector('[data-agy-digest-action="archive"]')?.textContent || '', /Archive Selected \(1\)/);

    // Archive selected -> archives ONLY stale-1, records receipt, shows inline .agy-digest-undo bar
    card.querySelector('[data-agy-digest-action="archive"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(rendererArchived, [{ cid: 'stale-1', archived: true }]);
    assert.ok(rpcCalls.some((c) => c.act === 'maintenance.receipt.record' && c.payload?.mode === 'archive' && c.payload.cids[0] === 'stale-1'));
    const undoBar = card.querySelector('.agy-digest-undo');
    assert.ok(undoBar, 'inline .agy-digest-undo bar appears after archive');
    assert.equal(
      card.querySelectorAll('[data-agy-digest-item="1"]').length,
      Number(card.querySelector('.agy-digest-count')?.textContent)
    );

    // Clicking [Undo] inside .agy-digest-undo restores stale-1 and clears receipt
    undoBar.querySelector('[data-agy-digest-action="undo-archive"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(rendererArchived[1], { cid: 'stale-1', archived: false });
    assert.ok(rpcCalls.some((c) => c.act === 'maintenance.receipt.record' && c.payload?.mode === 'unarchive' && c.payload.cids[0] === 'stale-1'));
    assert.match(card.querySelector('.agy-digest-status')?.textContent || '', /Restored 1 chats/);
    assert.equal(card.querySelector('.agy-digest-undo'), null);

    // Worktree [Clean] -> calls maintenance.worktree.remove and removes row
    const cleanBtn = card.querySelector('[data-agy-digest-action="remove-wt"]');
    assert.ok(cleanBtn);
    cleanBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    const rmWtCall = rpcCalls.find((c) => c.act === 'maintenance.worktree.remove' || c.act === 'removeOrphanWorktree');
    assert.ok(rmWtCall, 'worktree Clean calls maintenance.worktree.remove');
    assert.equal(rmWtCall.payload.repoRoot, '/repo-alpha');
    assert.equal(rmWtCall.payload.worktreePath, '/repo-alpha-wt/old');
    assert.equal(rmWtCall.payload.branch, 'feat/x');
    assert.equal(rmWtCall.payload.activeCid, 'chat-digest-1');
    assert.equal(card.querySelector('[data-agy-digest-kind="worktree"]'), null);
    assert.equal(
      card.querySelectorAll('[data-agy-digest-item="1"]').length,
      Number(card.querySelector('.agy-digest-count')?.textContent)
    );

    // Per-item × -> calls maintenance.item.dismiss, hides row immediately, and keeps badge === rows
    const dismissBtn = card.querySelector('[data-agy-digest-action="dismiss"][data-fp="chat:stale-2"]');
    assert.ok(dismissBtn);
    dismissBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    const dismissCall = rpcCalls.find((c) => c.act === 'maintenance.item.dismiss' || c.act === 'dismissMaintenanceItem');
    assert.ok(dismissCall, 'per-item × calls maintenance.item.dismiss');
    assert.equal(dismissCall.payload.fingerprint, 'chat:stale-2');
    assert.equal(dismissCall.payload.repoRoot, '/repo-alpha');
    assert.equal(card.querySelector('[data-agy-digest-fp="chat:stale-2"]'), null);
    assert.equal(
      card.querySelectorAll('[data-agy-digest-item="1"]').length,
      Number(card.querySelector('.agy-digest-count')?.textContent)
    );

    // otherWorkspaces footer is strictly read-only and routes clicks to openProjectById
    const footer = card.querySelector('.agy-digest-footer');
    assert.ok(footer, 'renders read-only otherWorkspaces footer');
    assert.equal(footer.querySelector('[data-agy-digest-action="archive"], [data-agy-digest-action="remove-wt"], [data-agy-digest-action="dismiss"]'), null, 'footer has zero mutation buttons');
    footer.querySelector('[data-agy-digest-action="other-workspaces"]').click();
    const betaBtn = card.querySelector('[data-agy-digest-action="open-project"][data-project-id="proj-beta"]');
    assert.ok(betaBtn, 'expands read-only list of other workspaces');
    betaBtn.click();
    assert.deepEqual(openedProjects, ['proj-beta']);

    // Verify Chinese labels on language switch (为 AlphaRepo 发起规范整理)
    doc.documentElement.setAttribute('data-ag-ux-lang', 'zh-CN');
    rt.sync();
    assert.match(card.querySelector('[data-agy-digest-action="distill"]')?.textContent || '', /为 AlphaRepo 发起规范整理/);

    // Collapse & expand toggle
    card.querySelector('[data-agy-digest-action="toggle"]').click();
    assert.equal(card.querySelector('.agy-digest-body'), null);
    card.querySelector('[data-agy-digest-action="toggle"]').click();
    assert.ok(card.querySelector('.agy-digest-body'));

    // Turning pref off removes card immediately
    prefs.setEnabled(false);
    assert.equal(doc.getElementById(CARD_ID), null);
    assert.equal(sections.querySelector(`#${CARD_ID}`), null);

    rt.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('overview-digest: 24h persisted undo-only strip (visibleCount===0, no badge, undo restore & dismiss-undo clear)', async () => {
  const { CARD_ID, createOverviewDigestRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'overview-digest.mjs')).href
  );
  const { JSDOM } = await import('jsdom');

  const usageCss = readFileSync(path.join(REPO, 'studio', 'styles', 'overview-usage.css'), 'utf8');
  const digestCssStart = usageCss.indexOf('#ag-claude-ov-sections #agy-ov-digest-card');
  assert.ok(digestCssStart !== -1);
  const digestCss = usageCss.slice(digestCssStart);
  assert.match(digestCss, /\[data-agy-digest-mode="undo-only"\]/);
  assert.match(digestCss, /\.agy-digest-undo-footer/);
  assert.equal(digestCss.includes('!important'), false, 'digest card CSS must not use !important');

  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div data-testid="overview-panel">
        <div id="ag-claude-ov-sections">
          <section id="agy-ov-usage-card"></section>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/chat-active' }
  );
  const keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });

  const prefs = { get: () => ({ maintenanceDigestEnabled: true }), subscribe: () => () => {} };

  try {
    const doc = dom.window.document;
    const rpcCalls = [];
    const bridgeCalls = [];
    let digestState = {
      ok: true,
      enabled: true,
      snoozed: false,
      mode: 'repo',
      activeRepoRoot: '/repo-alpha',
      activeProjectId: 'proj-alpha',
      activeProjectName: 'AlphaRepo',
      actionableCount: 0,
      scoped: { actionableCount: 0, ruleHealth: [], orphanWorktrees: [], staleChats: [] },
      undoReceipt: {
        id: 'rcpt-24h',
        repoRoot: '/repo-alpha',
        archivedIds: ['c1', 'c2'],
        titles: { c1: 'Chat One', c2: 'Chat Two' },
        expiresAtMs: Date.now() + 86_400_000,
      },
    };

    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: () => ({ cid: 'chat-active', repoRoot: '/repo-alpha', projectId: 'proj-alpha', projectName: 'AlphaRepo' }),
      getActiveConversationId: () => 'chat-active',
      archiveConversation: async (cid, archived) => {
        bridgeCalls.push({ cid, archived });
        return true;
      },
    };

    dom.window.__agProjectCall = async (act, payload) => {
      rpcCalls.push({ act, payload });
      if (act === 'maintenance.digest.get' || act === 'getMaintenanceDigest') return digestState;
      if (act === 'maintenance.digest.refresh' || act === 'refreshMaintenanceDigest') return digestState;
      if (act === 'maintenance.receipt.record' || act === 'recordMaintenanceArchiveReceipt') {
        if (payload?.mode === 'unarchive') {
          digestState = {
            ...digestState,
            actionableCount: 2,
            scoped: {
              actionableCount: 2,
              ruleHealth: [],
              orphanWorktrees: [],
              staleChats: [
                { fingerprint: 'chat:c1', cid: 'c1', title: 'Chat One', reason: 'stale', ageDays: 10, repoRoot: '/repo-alpha' },
                { fingerprint: 'chat:c2', cid: 'c2', title: 'Chat Two', reason: 'stale', ageDays: 12, repoRoot: '/repo-alpha' },
              ],
            },
            undoReceipt: null,
          };
          return { ok: true, mode: 'unarchive', remainingReceipts: 0 };
        }
        if (payload?.mode === 'clear') {
          digestState = { ...digestState, undoReceipt: null };
          return { ok: true, mode: 'clear' };
        }
      }
      return { ok: false };
    };

    // A. Reload with visibleCount===0 and persisted 24h undoReceipt -> compact undo-only strip, NO badge, clicking Undo restores chats
    const rtRestore = createOverviewDigestRuntime({ studioPrefs: prefs });
    rtRestore.sync();
    await new Promise((r) => setTimeout(r, 25));

    const card = doc.getElementById(CARD_ID);
    assert.ok(card, 'mounts #agy-ov-digest-card in undo-only mode when visibleCount===0 & undoReceipt exists');
    assert.equal(card.getAttribute('data-agy-digest-mode'), 'undo-only');
    assert.equal(card.querySelector('.agy-digest-count'), null, 'undo-only strip MUST NOT render .agy-digest-count badge');
    const strip = card.querySelector('.agy-digest-undo-footer');
    assert.ok(strip, 'renders .agy-digest-undo-footer');
    assert.match(strip.textContent || '', /Recently archived 2/);
    const undoBtn = strip.querySelector('[data-agy-digest-action="undo-archive"]');
    const dismissBtn = strip.querySelector('[data-agy-digest-action="dismiss-undo"]');
    assert.ok(undoBtn);
    assert.equal(undoBtn.textContent, 'Undo');
    assert.ok(dismissBtn);
    assert.equal(dismissBtn.getAttribute('aria-label'), 'Dismiss undo');

    undoBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(bridgeCalls, [{ cid: 'c1', archived: false }, { cid: 'c2', archived: false }]);
    assert.ok(rpcCalls.some((c) => c.act === 'maintenance.receipt.record' && c.payload?.mode === 'unarchive' && c.payload.cids.length === 2));
    assert.equal(card.getAttribute('data-agy-digest-mode'), null, 'leaves undo-only mode after chats restored');
    assert.equal(card.querySelector('.agy-digest-count')?.textContent, '2');
    assert.match(card.querySelector('.agy-digest-status')?.textContent || '', /Restored 2 chats/);
    rtRestore.dispose();

    // B. Clicking dismiss-undo in undo-only mode calls maintenance.receipt.record({ mode: 'clear' }) and unmounts card (0 DOM)
    rpcCalls.length = 0;
    const stalePayloadWithReceipt = {
      ok: true,
      enabled: true,
      snoozed: false,
      mode: 'repo',
      activeRepoRoot: '/repo-alpha',
      activeProjectId: 'proj-alpha',
      activeProjectName: 'AlphaRepo',
      actionableCount: 0,
      scoped: { actionableCount: 0, ruleHealth: [], orphanWorktrees: [], staleChats: [] },
      undoReceipt: {
        id: 'rcpt-24h-dismiss',
        repoRoot: '/repo-alpha',
        archivedIds: ['c1', 'c2'],
        expiresAtMs: Date.now() + 86_400_000,
      },
    };
    digestState = stalePayloadWithReceipt;

    const rtDismiss = createOverviewDigestRuntime({ studioPrefs: prefs });
    rtDismiss.sync();
    await new Promise((r) => setTimeout(r, 25));

    const card2 = doc.getElementById(CARD_ID);
    assert.ok(card2);
    assert.equal(card2.getAttribute('data-agy-digest-mode'), 'undo-only');
    assert.equal(card2.querySelector('.agy-digest-count'), null);

    card2.querySelector('[data-agy-digest-action="dismiss-undo"]').click();
    await new Promise((r) => setTimeout(r, 20));
    const clearCall = rpcCalls.find((c) => c.act === 'maintenance.receipt.record' && c.payload?.mode === 'clear');
    assert.ok(clearCall, 'dismiss-undo calls maintenance.receipt.record({ mode: "clear" })');
    assert.equal(clearCall.payload.repoRoot, '/repo-alpha');
    assert.equal(doc.getElementById(CARD_ID), null, 'card unmounts cleanly to 0 DOM after dismiss-undo');

    // Stale fetch still carrying the dismissed receipt ID must not resurrect the card
    digestState = stalePayloadWithReceipt;
    rtDismiss.sync();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(doc.getElementById(CARD_ID), null);
    rtDismiss.dispose();

    // C. Full card (visibleCount > 0) with persisted undo also includes dismiss-undo button in footer
    rpcCalls.length = 0;
    digestState = {
      ok: true,
      enabled: true,
      snoozed: false,
      mode: 'repo',
      activeRepoRoot: '/repo-alpha',
      activeProjectId: 'proj-alpha',
      activeProjectName: 'AlphaRepo',
      actionableCount: 1,
      scoped: {
        actionableCount: 1,
        ruleHealth: [],
        orphanWorktrees: [],
        staleChats: [{ fingerprint: 'chat:c3', cid: 'c3', title: 'Chat Three', reason: 'stale', ageDays: 9, repoRoot: '/repo-alpha' }],
      },
      undoReceipt: {
        id: 'rcpt-full-footer',
        repoRoot: '/repo-alpha',
        archivedIds: ['c1'],
        expiresAtMs: Date.now() + 86_400_000,
      },
    };
    const rtFullFooter = createOverviewDigestRuntime({ studioPrefs: prefs });
    rtFullFooter.sync();
    await new Promise((r) => setTimeout(r, 25));

    const card3 = doc.getElementById(CARD_ID);
    assert.ok(card3);
    assert.equal(card3.getAttribute('data-agy-digest-mode'), null);
    assert.equal(card3.querySelector('.agy-digest-count')?.textContent, '1');
    const fullDismissUndo = card3.querySelector('.agy-digest-footer [data-agy-digest-action="dismiss-undo"]');
    assert.ok(fullDismissUndo, 'full card footer renders dismiss-undo beside persisted undo link');
    fullDismissUndo.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(rpcCalls.some((c) => c.act === 'maintenance.receipt.record' && c.payload?.mode === 'clear'));
    assert.ok(doc.getElementById(CARD_ID), 'full card stays mounted with remaining actionable row');
    assert.equal(card3.querySelector('.agy-digest-footer [data-agy-digest-action="undo-archive"]'), null);
    rtFullFooter.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('overview-digest: worktree has_ignored_files sample paths & archive recently_active skipped status', async () => {
  const { CARD_ID, createOverviewDigestRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'overview-digest.mjs')).href
  );
  const { JSDOM } = await import('jsdom');

  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div data-testid="overview-panel">
        <div id="ag-claude-ov-sections">
          <section id="agy-ov-usage-card"></section>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/chat-active' }
  );
  const keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });

  const prefs = { get: () => ({ maintenanceDigestEnabled: true }), subscribe: () => () => {} };

  try {
    const doc = dom.window.document;
    const archivedByBridge = [];
    let dryRunResponse = {
      ok: true,
      dryRun: true,
      candidates: [],
      archived: [],
      skipped: [
        { cid: 'stale-1', reason: 'recently_active' },
        { cid: 'stale-2', reason: 'recently_active' },
      ],
    };
    let digestState = {
      ok: true,
      enabled: true,
      snoozed: false,
      mode: 'repo',
      activeRepoRoot: '/repo-alpha',
      activeProjectId: 'proj-alpha',
      activeProjectName: 'AlphaRepo',
      actionableCount: 3,
      scoped: {
        actionableCount: 3,
        ruleHealth: [],
        orphanWorktrees: [
          { fingerprint: 'wt:ignored', repoRoot: '/repo-alpha', worktreePath: '/repo-alpha-wt/exp', branch: 'feat/exp', mergeKind: 'merge' },
        ],
        staleChats: [
          { fingerprint: 'chat:stale-1', cid: 'stale-1', title: 'Chat One', reason: 'stale', ageDays: 10, repoRoot: '/repo-alpha' },
          { fingerprint: 'chat:stale-2', cid: 'stale-2', title: 'Chat Two', reason: 'stale', ageDays: 14, repoRoot: '/repo-alpha' },
        ],
      },
      undoReceipt: null,
    };

    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: () => ({ cid: 'chat-active', repoRoot: '/repo-alpha', projectId: 'proj-alpha', projectName: 'AlphaRepo' }),
      getActiveConversationId: () => 'chat-active',
      archiveConversation: async (cid, archived) => {
        archivedByBridge.push({ cid, archived });
        return true;
      },
    };

    dom.window.__agProjectCall = async (act, payload) => {
      if (act === 'maintenance.digest.get' || act === 'getMaintenanceDigest') return digestState;
      if (act === 'maintenance.digest.refresh' || act === 'refreshMaintenanceDigest') return digestState;
      if (act === 'maintenance.worktree.remove' || act === 'removeOrphanWorktree') {
        return { ok: false, reason: 'has_ignored_files', ignoredPaths: ['outputs/', '.env'] };
      }
      if ((act === 'maintenance.conversations.archive' || act === 'archiveStaleConversations') && payload?.dryRun === true) {
        return dryRunResponse;
      }
      if (act === 'maintenance.receipt.record' || act === 'recordMaintenanceArchiveReceipt') {
        const archivedSet = new Set(payload?.cids || []);
        digestState = {
          ...digestState,
          scoped: { ...digestState.scoped, staleChats: digestState.scoped.staleChats.filter((c) => !archivedSet.has(c.cid)) },
        };
        return { ok: true, mode: 'archive' };
      }
      return { ok: false };
    };

    const rt = createOverviewDigestRuntime({ studioPrefs: prefs });
    rt.sync();
    await new Promise((r) => setTimeout(r, 25));

    const card = doc.getElementById(CARD_ID);
    assert.ok(card);
    // Ellipsized title/meta elements must expose full text via `title` attribute (live probe truncation contract)
    for (const node of card.querySelectorAll('.agy-digest-item-title, .agy-digest-item-meta')) {
      assert.ok(node.getAttribute('title'), `expected title tooltip on ${node.className}`);
    }

    // 1. has_ignored_files renders sample paths (outputs/, .env) in .agy-digest-status (EN & ZH)
    card.querySelector('[data-agy-digest-action="remove-wt"]').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(card.querySelector('.agy-digest-status')?.textContent, 'Refused: ignored files present (outputs/, .env)');
    assert.ok(card.querySelector('[data-agy-digest-kind="worktree"]'), 'refused worktree row stays visible');

    doc.documentElement.setAttribute('data-ag-ux-lang', 'zh-CN');
    rt.sync();
    card.querySelector('[data-agy-digest-action="remove-wt"]').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(card.querySelector('.agy-digest-status')?.textContent, '包含未入库/忽略文件（outputs/, .env），已拒绝清理');

    // 2. recently_active dryRun all-skipped renders specific human-readable copy (ZH & EN)
    card.querySelector('[data-agy-digest-action="archive"]').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(archivedByBridge.length, 0);
    assert.equal(card.querySelector('.agy-digest-status')?.textContent, '所选对话近期已重新活跃，已跳过归档');

    doc.documentElement.setAttribute('data-ag-ux-lang', 'en');
    rt.sync();
    card.querySelector('[data-agy-digest-action="archive"]').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(card.querySelector('.agy-digest-status')?.textContent, 'Selected chats became active recently — skipped');

    // 3. Partial archive + recently_active skipped renders concise count/reason
    dryRunResponse = {
      ok: true,
      dryRun: true,
      candidates: ['stale-1'],
      archived: [],
      skipped: [{ cid: 'stale-2', reason: 'recently_active' }],
    };
    card.querySelector('[data-agy-digest-action="archive"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(archivedByBridge, [{ cid: 'stale-1', archived: true }]);
    assert.equal(card.querySelector('.agy-digest-status')?.textContent, 'Archived 1 chats (1 skipped: recently active)');

    rt.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});
