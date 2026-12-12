import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

test('PWA file-transfer helpers & timeline file:/// download buttons', async () => {
  const ft = await import('../remote/pwa/src/file-transfer.mjs');
  const tl = await import('../remote/pwa/src/timeline-view.mjs');

  assert.equal(ft.isInlineImageFile({ name: 'a.png', type: 'image/png' }), true);
  assert.equal(ft.isInlineImageFile({ name: 'doc.pdf', type: 'application/pdf' }), false);
  assert.equal(ft.formatAttachmentSize(1536), '2 KB');

  const composed = ft.composeTextWithUploadedFiles('请帮我分析这份报表', [
    { name: 'sales.xlsx', sizeBytes: 204800, hostPath: 'C:\\brain\\cid\\uploads\\sales.xlsx' },
  ]);
  assert.match(composed, /请帮我分析这份报表/);
  assert.match(composed, /\[已上传附件\]/);
  assert.match(composed, /sales\.xlsx/);

  const dom = new JSDOM('<!doctype html><html><body><div id="md"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    let openedArt = null;
    let downloadedHref = null;
    const node = tl.renderSafeMarkdown(
      '查看 [plan.md](file:///C:/Users/u/.gemini/antigravity/brain/11111111-1111-4111-8111-111111111111/plan.md) 和 [report.pdf](file:///C:/work/report.pdf)',
      {
        onOpenArtifact: (cid, name) => {
          openedArt = `${cid}:${name}`;
        },
        onDownloadFile: (href) => {
          downloadedHref = href;
        },
      }
    );
    const artBtn = node.querySelector('.rc-md-artifact-link');
    const dlBtn = node.querySelector('.rc-md-file-dl');
    assert.ok(artBtn, 'brain .md artifact keeps preview link');
    assert.ok(dlBtn, 'non-.md file:/// renders clickable download button');
    artBtn.click();
    dlBtn.click();
    assert.equal(openedArt, '11111111-1111-4111-8111-111111111111:plan.md');
    assert.equal(downloadedHref, 'file:///C:/work/report.pdf');

    // New Project modal mounts inside fixed .rc-modal-backdrop with .rc-modal-card
    const projModal = await import('../remote/pwa/src/project-modal.mjs');
    const createdCalls = [];
    const handle = projModal.openNewProjectModal({
      canWrite: true,
      wsClient: {
        listHostDirs: async () => ({
          ok: true,
          currentPath: 'C:\\work',
          parentPath: 'C:\\',
          canCreateHere: true,
          roots: [{ label: 'work', path: 'C:\\work' }],
          entries: [{ name: 'demo', path: 'C:\\work\\demo', isGitRepo: true }],
        }),
        createProject: async (p) => {
          createdCalls.push(p);
          return { ok: true, project: { id: 'p-1', name: p.name } };
        },
      },
      onCreated: () => {},
    });
    assert.ok(handle);
    await new Promise((r) => setTimeout(r, 15));
    const backdrop = dom.window.document.querySelector('.rc-modal-backdrop.rc-project-modal-overlay');
    assert.ok(backdrop, 'project modal must use fixed .rc-modal-backdrop');
    assert.ok(backdrop.querySelector('.rc-modal-card.rc-project-modal'), 'project modal must use .rc-modal-card');
    assert.equal(backdrop.querySelectorAll('.rc-proj-dir-item').length, 1);
    backdrop.querySelector('.rc-btn.is-primary').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].name, 'work');
    assert.equal(createdCalls[0].folderPath, 'C:\\work');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Full-history latestStepPlan fallback survives tail slicing & byte budget; composer exposes separate image & file pickers', async () => {
  const composerMod = await import('../remote/pwa/src/composer-bar.mjs');
  const diskMod = await import('../core/daemon/remote/disk-fallback.mjs');

  // 1. Active plan in fallbackPlan surfaces immediately even when tail steps contain no update_steps
  const tailOnlySteps = [
    { idx: 180, type: 'PLANNER_RESPONSE', text: '正在继续执行第 3 步…' },
    { idx: 181, type: 'PLANNER_RESPONSE', text: '跑编译中…' },
  ];
  const fallbackActive = {
    stepIdx: 12,
    items: [
      { title: '初始化环境', status: 'done' },
      { title: '编译大模块', status: 'in_progress' },
      { title: '验收测试', status: 'pending' },
    ],
    hasLaterUserTurn: false,
  };
  const resolved = composerMod.extractLatestStepPlan(tailOnlySteps, fallbackActive);
  assert.ok(resolved, 'must restore active plan from snapshot.latestStepPlan without loading older pages');
  assert.equal(resolved.done, 1);
  assert.equal(resolved.total, 3);
  assert.equal(resolved.activeTitle, '编译大模块');

  // 2. Completed fallback plan superseded by a newer USER_INPUT stays hidden
  const supersededDone = composerMod.extractLatestStepPlan(
    [{ idx: 180, type: 'USER_INPUT', text: '开启新话题' }],
    { stepIdx: 12, items: [{ title: '旧任务', status: 'done' }], hasLaterUserTurn: false }
  );
  assert.equal(supersededDone, null);

  // 3. applySnapshotByteBudget preserves latestStepPlan even when older steps are evicted
  const bigSteps = [
    {
      idx: 1,
      type: 'PLANNER_RESPONSE',
      text: 'x'.repeat(2000),
      toolCalls: [
        {
          id: 'tc-p',
          name: 'update_steps',
          args: JSON.stringify({ steps: [{ title: '远古计划', status: 'in_progress' }] }),
        },
      ],
    },
    { idx: 2, type: 'PLANNER_RESPONSE', text: 'y'.repeat(4000) },
  ];
  const budgeted = diskMod.applySnapshotByteBudget({ cascadeId: 'c1', steps: bigSteps }, 5000);
  assert.ok(budgeted.latestStepPlan, 'byte budget trimming must preserve latestStepPlan');
  assert.equal(budgeted.latestStepPlan.items[0].title, '远古计划');
  assert.equal(diskMod.MAX_STEP_PLAN_LOOKBACK_STEPS, 400);

  // 4. Composer footer renders single "+" button with 3-item popover: 相机 / 图片 / 文件
  const dom = new JSDOM('<!doctype html><html><body><div id="pop" class="rc-hidden"></div><div id="footer"></div></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    let pickedCam = 0;
    let pickedImg = 0;
    let pickedFile = 0;
    const footerEl = dom.window.document.getElementById('footer');
    const popEl = dom.window.document.getElementById('pop');
    composerMod.renderComposerFooterBar(
      { composerFooter: footerEl, attachPopover: popEl },
      {
        canWrite: true,
        online: true,
        hasSelection: true,
        onPickCamera: () => {
          pickedCam += 1;
        },
        onPickImages: () => {
          pickedImg += 1;
        },
        onPickFiles: () => {
          pickedFile += 1;
        },
      }
    );
    const plusBtns = footerEl.querySelectorAll('.rc-attach-btn');
    assert.equal(plusBtns.length, 1, 'composer must keep a single "+" attach button');
    plusBtns[0].click();
    const items = Array.from(popEl.querySelectorAll('.rc-attach-menu-item'));
    assert.deepEqual(
      items.map((x) => x.textContent.trim()),
      ['相机', '图片', '文件']
    );
    items[0].click();
    assert.equal(pickedCam, 1);
    plusBtns[0].click();
    popEl.querySelector('[data-attach-kind="image"]').click();
    assert.equal(pickedImg, 1);
    plusBtns[0].click();
    popEl.querySelector('[data-attach-kind="file"]').click();
    assert.equal(pickedFile, 1);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('detail header removes redundant 操作 buttons and wires top-right 3-dot button to conversation actions (AGY & Codex)', async () => {
  const { createWorkspaceShellDom } = await import('../remote/pwa/src/workspace-shell.mjs');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  try {
    const rootEl = dom.window.document.createElement('div');
    for (const activeEngine of ['agy', 'codex']) {
      let settingsClicks = 0;
      let convoActionClicks = 0;
      const shell = createWorkspaceShellDom({
        rootEl,
        state: { searchQuery: '', turboWriteConfirmed: false, activeEngine, layoutPref: 'auto' },
        layoutButtonLabel: (p) => `视图: ${p || 'auto'}`,
        handlers: {
          onToggleMoreMenu: () => { settingsClicks += 1; },
          onOpenSelectedConvoActions: () => { convoActionClicks += 1; },
        },
      });
      assert.equal(shell.detailEngineBadge.getAttribute('data-engine'), activeEngine);
      const detailHead = rootEl.querySelector('.rc-detail-head');
      assert.ok(detailHead);
      const allDetailBtns = Array.from(detailHead.querySelectorAll('button'));
      assert.equal(allDetailBtns.some((b) => b.textContent.trim() === '操作'), false, 'redundant 操作 text button must be removed');
      const detailMore = detailHead.querySelector('.rc-detail-more-btn.rc-detail-convo-act-btn');
      assert.ok(detailMore, 'top-right 3-dot conversation action button must exist');
      assert.equal(detailMore.getAttribute('aria-label'), '会话操作');
      detailMore.click();
      assert.equal(convoActionClicks, 1, 'detail 3-dot click opens conversation actions');
      assert.equal(settingsClicks, 0, 'detail 3-dot click must NOT open settings');
      const topRefresh = shell.topbar.querySelector('button[aria-label="刷新"]');
      const topMore = shell.topbar.querySelector('button[aria-label="更多选项"]');
      assert.ok(topRefresh?.classList.contains('rc-topbar-act-btn'), 'mobile topbar refresh button must use circular glass act-btn style');
      assert.ok(topMore?.classList.contains('rc-topbar-act-btn'), 'mobile topbar 3-dot button must use circular glass act-btn style');
      assert.equal(shell.topbar.querySelectorAll('.rc-topbar-act-btn').length, 4, 'desktop+mobile refresh & 3-dot buttons all carry rc-topbar-act-btn');
      topMore?.click();
      assert.equal(settingsClicks, 1, 'list topbar 3-dot button still opens settings');
    }
    const mobCss = fs.readFileSync(path.join(REPO, 'remote/pwa/src/styles/mobile-polish.css'), 'utf8');
    const glassCss = fs.readFileSync(path.join(REPO, 'remote/pwa/src/styles/liquid-glass.css'), 'utf8');
    const deskCss = fs.readFileSync(path.join(REPO, 'remote/pwa/src/styles/desktop-workbench.css'), 'utf8');
    assert.match(mobCss, /:is\(\.rc-detail-more-btn,\s*\.rc-topbar-act-btn\)\s*\{/);
    assert.match(mobCss, /\.rc-topbar \.rc-topbar-act-btn\s*\{/);
    assert.match(deskCss, /\.rc-detail-more-btn\s*\{/);
    assert.match(deskCss, /\.rc-topbar \.rc-topbar-act-btn\s*\{/);
    assert.match(glassCss, /\.rc-topbar \.rc-topbar-act-btn,\.rc-detail-head :is\(\.rc-btn,\.rc-back-btn,\.rc-detail-more-btn\)/);
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('AGY disk-fallback decodes user media & timeline renders compact click-to-preview image chips without auto-preview', async () => {
  const { readConversationSnapshotFromDisk } = await import('../core/daemon/remote/disk-fallback.mjs');
  const { renderDetailTimeline } = await import('../remote/pwa/src/timeline-view.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-media-'));
  const cid = '22222222-2222-4222-8222-222222222222';
  const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const imgUri1 = `C:/Users/demo/.gemini/antigravity/brain/${cid}/.user_uploaded/uploaded_media_1.webp`;
  const imgUri2 = `C:/Users/demo/.gemini/antigravity/brain/${cid}/.user_uploaded/uploaded_media_2.png`;
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-08T01:00:00Z',
        content: '<USER_REQUEST>\n看下这张图\n</USER_REQUEST>',
        media: [{ mime_type: 'image/webp', uri: imgUri1 }],
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-08T01:00:05Z',
        content: '这是结果图：![效果图](C:\\work\\out.png) 以及 [原图](file:///C:/work/raw.webp)',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-08T01:01:00Z',
        content: '<USER_REQUEST>\n对比两张图\n</USER_REQUEST>',
        media: [
          { mime_type: 'image/webp', uri: imgUri1 },
          { mime_type: 'image/png', uri: imgUri2 },
        ],
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const dom = new JSDOM('<!doctype html><html><body><h2 id="t"></h2><div id="s"></div><div id="tl"></div></body></html>', { url: 'http://localhost/' });
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  try {
    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir });
    assert.equal(snap.steps.length, 3);
    assert.equal(snap.steps[0].mediaCount, 1);
    assert.equal(snap.steps[0].images?.[0]?.path, imgUri1);
    assert.equal(snap.steps[2].mediaCount, 2);
    assert.equal(snap.steps[2].images?.length, 2);

    const previews = [];
    const tl = dom.window.document.getElementById('tl');
    renderDetailTimeline({
      state: {
        selectedId: cid,
        conversations: [{ id: cid, title: '图片测试', status: 'IDLE' }],
        snapshots: new Map([[cid, snap]]),
        streams: new Map(),
        hideThinkingProse: true,
        verboseSteps: false,
      },
      refs: { detailTitle: dom.window.document.getElementById('t'), detailSub: dom.window.document.getElementById('s'), timeline: tl },
      onSelectConversation: () => {},
      onPreviewFile: (fp, lbl) => previews.push({ fp, lbl }),
    });

    // Zero inline <img> auto-preview anywhere in timeline (user or assistant)
    assert.equal(tl.querySelectorAll('img').length, 0, 'timeline must not auto-render inline <img> preview');

    // Step 0 (1 image): clickable badge "附带 1 张图片" opens preview
    const badges = tl.querySelectorAll('.rc-step-media-badge');
    assert.equal(badges.length, 2);
    assert.ok(badges[0].textContent.includes('附带 1 张图片'));
    assert.equal(badges[0].classList.contains('is-clickable'), true);
    badges[0].click();
    assert.equal(previews.at(-1)?.fp, imgUri1);

    // Step 1 (assistant reply): Markdown image & file:/// image link render clickable image icon buttons
    const assistantImgBtns = tl.querySelectorAll('.rc-step[data-role="assistant"] .rc-img-icon-btn');
    assert.equal(assistantImgBtns.length, 2);
    assistantImgBtns[0].click();
    assert.equal(previews.at(-1)?.fp, 'C:\\work\\out.png');
    assistantImgBtns[1].click();
    assert.equal(previews.at(-1)?.fp, 'file:///C:/work/raw.webp');

    // Step 2 (2 images): badge "附带 2 张图片" + 2 clickable per-image icon chips
    assert.ok(badges[1].textContent.includes('附带 2 张图片'));
    const multiChips = tl.querySelectorAll('.rc-step-img-chips .rc-img-icon-btn');
    assert.equal(multiChips.length, 2);
    multiChips[1].click();
    assert.equal(previews.at(-1)?.fp, imgUri2);
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AGY desktop sidebar collapsed/expandedMore/cap sync, water-filling, urgent protection, show-more/less toggle & local override preservation', async () => {
  const { readRemoteStudioPrefs } = await import(pathToFileURL(path.join(REPO, 'core/daemon/remote/studio-bridge.mjs')).href);
  const { createRemoteTapModule } = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap.mjs')).href);
  const sb = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/sidebar-view.mjs')).href);
  const { createTapSessionController } = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/tap-session.mjs')).href);

  // 1. studio-bridge forwards sidebarProjectCap* and cooldown prefs
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-prefs-'));
  const prefsFile = path.join(tmpDir, 'studio-prefs.json');
  fs.writeFileSync(prefsFile, JSON.stringify({ sidebarProjectCapEnabled: false, sidebarProjectMaxPerProject: 3, sidebarProjectMaxTotal: 6, sidebarProjectSortCooldownSec: 60 }));
  const prefs = readRemoteStudioPrefs({ studioPrefsFile: prefsFile });
  assert.equal(prefs.sidebarProjectCapEnabled, false);
  assert.equal(prefs.sidebarProjectMaxPerProject, 3);
  assert.equal(prefs.sidebarProjectMaxTotal, 6);
  assert.equal(prefs.sidebarProjectSortCooldownSec, 60);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><div id="list"></div></body></html>', { url: 'http://localhost/' });
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevLs = globalThis.localStorage;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;
  try {
    // 2. remote-tap enriches projects & sidebarCap from __agySidebarProjectState and fallback
    const noop = () => {};
    dom.window.document.getElementById('root').__reactContainer$t = {
      memoizedProps: {
        store: {
          getState: () => ({
            sidebarProjects: { projects: [{ id: 'p-a', name: 'Alpha' }, { id: 'p-b', name: 'Beta' }, { id: 'p-c', name: 'Gamma' }] },
            trajectorySummaries: { summaries: {}, indexes: {} },
          }),
          subscribe: () => noop,
        },
        lsClient: { sendUserCascadeMessage: noop, handleCascadeUserInteraction: noop, createAgentStateProviderForConvo: noop, getCascadeTrajectory: noop },
      },
    };
    dom.window.__agySidebarProjectState = { collapsedKeys: ['p-b'], expandedGroupKeys: ['p-c'], cap: { enabled: true, maxPerProject: 4, maxTotal: 8 }, allocByKey: { 'p-a': 3 } };
    const tap = createRemoteTapModule({ state: { disposed: false } });
    const sum1 = dom.window.__agRemoteTap.listSummaries();
    assert.deepEqual(sum1.sidebarCap, { enabled: true, maxPerProject: 4, maxTotal: 8 });
    assert.deepEqual(sum1.projects.find((p) => p.id === 'p-a'), { id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: false, visibleLimit: 3 });
    assert.deepEqual(sum1.projects.find((p) => p.id === 'p-b'), { id: 'p-b', name: 'Beta', collapsed: true, expandedMore: false });
    assert.deepEqual(sum1.projects.find((p) => p.id === 'p-c'), { id: 'p-c', name: 'Gamma', collapsed: false, expandedMore: true });
    delete dom.window.__agySidebarProjectState;
    dom.window.localStorage.setItem('agy_sbp_collapsed_v1', JSON.stringify(['p-c']));
    dom.window.document.documentElement.setAttribute('data-agy-sb-cap', '0');
    const sumFb = dom.window.__agRemoteTap.listSummaries();
    assert.equal(sumFb.sidebarCap.enabled, false);
    assert.equal(sumFb.projects.find((p) => p.id === 'p-c')?.collapsed, true);
    tap.dispose();

    // 3. Water-filling 4/8 + urgent protection + Show more / Show less ("收起") + local override preservation
    const mkChat = (p, i, extra = {}) => ({ id: `${p}-0000-4000-8000-${String(i).padStart(12, '0')}`, title: `${p}-${i}`, status: 'IDLE', projectId: p, lastModifiedTime: new Date(1700000000000 - i * 1000).toISOString(), waitingSteps: [], ...extra });
    const convos = [
      ...Array.from({ length: 6 }, (_, i) => mkChat('p-a', i, i === 5 ? { status: 'RUNNING', turnActive: true } : {})),
      ...Array.from({ length: 5 }, (_, i) => mkChat('p-b', i)),
      ...Array.from({ length: 5 }, (_, i) => mkChat('p-c', i)),
    ];
    const pwaState = {
      selectedId: null, filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'project',
      pinnedCollapsed: false, collapsedProjects: new Set(), expandedProjectGroups: new Set(), lastDesktopCollapsed: new Map(), lastDesktopExpanded: new Map(),
      tapProjects: [], tapSidebarCap: null, sidebarCap: null, conversations: [], snapshots: new Map(), streams: new Map(),
    };
    const tapCtrl = createTapSessionController({
      state: pwaState, alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false, getUnreadIds: () => [] },
      mobileHistory: { bind: noop, enterDetail: noop }, getWorkspaceRefs: () => ({}), getResolvedLayoutMode: () => 'desktop',
      ensureGlobalUiListeners: noop, updateGlobalPreset: noop, setActionNotice: noop, resetCancelConfirm: noop, refreshModels: noop, refreshDecisionInbox: noop,
      renderWorkspace: noop, renderTopStatus: noop, renderStudioPanels: noop, renderFilterChips: noop, renderSidebarProjectsBar: noop, renderSidebarList: noop, renderDetailTimeline: noop, renderDecisionInbox: noop, renderMoreMenu: noop, syncComposerControls: noop,
    });
    const baseProjects = [
      { id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: false },
      { id: 'p-b', name: 'Beta', collapsed: false, expandedMore: false },
      { id: 'p-c', name: 'Gamma', collapsed: true, expandedMore: false },
    ];
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { changed: convos, projects: baseProjects, sidebarCap: { enabled: true, maxPerProject: 4, maxTotal: 8 } } });
    assert.deepEqual(pwaState.tapSidebarCap, { enabled: true, maxPerProject: 4, maxTotal: 8 });
    assert.equal(pwaState.collapsedProjects.has('p-c'), true);

    const listEl = dom.window.document.getElementById('list');
    const render = () => sb.renderSidebarListView({
      state: pwaState, refs: { sidebarList: listEl }, resolvedLayoutMode: 'desktop', onSelectConversation: noop,
      onToggleCollapseProject: (k) => { pwaState.collapsedProjects.has(k) ? pwaState.collapsedProjects.delete(k) : pwaState.collapsedProjects.add(k); render(); },
      onToggleExpandGroup: (k) => { pwaState.expandedProjectGroups.has(k) ? pwaState.expandedProjectGroups.delete(k) : pwaState.expandedProjectGroups.add(k); render(); },
    });
    render();
    const grps = () => Array.from(listEl.querySelectorAll('.rc-proj-group'));
    assert.equal(grps()[0].querySelectorAll('.rc-convo-item').length, 4, '6 + 5 under 4/8 -> 4 + 4');
    assert.equal(grps()[0].querySelector('.rc-convo-title')?.textContent, 'p-a-5', 'urgent RUNNING chat promoted to top');
    assert.equal(grps()[0].querySelector('.rc-proj-show-more')?.textContent, '展开余下的 2 条');
    assert.equal(grps()[2].getAttribute('data-collapsed'), 'true');
    grps()[0].querySelector('.rc-proj-show-more').click();
    assert.equal(grps()[0].querySelectorAll('.rc-convo-item').length, 6);
    assert.equal(grps()[0].querySelector('.rc-proj-show-more')?.textContent, '收起');
    grps()[0].querySelector('.rc-proj-show-more').click();
    assert.equal(grps()[0].querySelectorAll('.rc-convo-item').length, 4);

    // Local toggle on p-c survives unchanged desktop delta, then syncs when desktop changes
    grps()[2].querySelector('.rc-proj-group-head').click();
    assert.equal(pwaState.collapsedProjects.has('p-c'), false);
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } });
    assert.equal(pwaState.collapsedProjects.has('p-c'), false, 'unchanged desktop state must preserve local expand');
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: [baseProjects[0], baseProjects[1], { id: 'p-c', name: 'Gamma', collapsed: false, expandedMore: false }] } });
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } });
    assert.equal(pwaState.collapsedProjects.has('p-c'), true, 'desktop change must re-sync collapsed state');

    // Disabled cap shows all without Show more
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { sidebarCap: { enabled: false, maxPerProject: 4, maxTotal: 8 } } });
    render();
    assert.equal(grps()[0].querySelectorAll('.rc-convo-item').length, 6);
    assert.equal(grps()[0].querySelector('.rc-proj-show-more'), null);
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
  }
});

test('AGY PWA bidirectional project collapse/expandMore sends convo.project.state & anti-bounce ignores stale desktop deltas', async () => {
  const sb = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/sidebar-view.mjs')).href);
  const { createTapSessionController } = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/tap-session.mjs')).href);
  const { createRemoteWsClient } = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/ws-client.mjs')).href);
  const crypto = await import('node:crypto');

  const dom = new JSDOM('<!doctype html><html><body><div id="list"></div></body></html>', { url: 'http://localhost/' });
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevLs = globalThis.localStorage, prevWs = globalThis.WebSocket, prevFetch = globalThis.fetch;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;
  let wsClient = null;
  try {
    // 1. Verify wsClient.setProjectSidebarState sends convo.project.state over WebSocket
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const sentFrames = [];
    class FakeWs {
      static OPEN = 1;
      static CONNECTING = 0;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor() {
        this.readyState = 1;
        this.listeners = new Map();
        queueMicrotask(() => this.emit('open', {}));
      }
      addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
      removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
      emit(t, ev) { for (const fn of this.listeners.get(t) || []) fn(ev); }
      send(raw) {
        const msg = JSON.parse(raw);
        sentFrames.push(msg);
        if (msg.type === 'hello') {
          queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'welcome', epoch: 'ep-ag', seq: 1, deviceRole: 'steer', health: { ok: true, hostAttached: true }, conversations: [] }) }));
        } else if (msg.type === 'req' && msg.method === 'convo.project.state') {
          queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true, ...msg.params } }) }));
        }
      }
      close() { this.readyState = 3; }
    }
    globalThis.WebSocket = FakeWs;
    globalThis.fetch = async () => ({
      ok: true, status: 200, url: 'http://localhost/api/auth/challenge',
      headers: { get: () => 'application/json' },
      json: async () => ({ ok: true, nonce: 'nonce-ag-1' }),
    });
    let wsReady = false;
    wsClient = createRemoteWsClient({ deviceId: 'dev-ag-1', privateKey: kp.privateKey }, { onWelcome: () => { wsReady = true; } });
    for (let i = 0; i < 40 && !wsReady; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(wsReady, true);

    await wsClient.setProjectSidebarState({ projectKey: 'p-c', projectName: 'Gamma', collapsed: false });
    await wsClient.setProjectSidebarState({ projectKey: 'p-a', projectName: 'Alpha', expandedMore: true });
    const reqs = sentFrames.filter((f) => f.type === 'req' && f.method === 'convo.project.state');
    assert.equal(reqs.length, 2);
    assert.deepEqual(reqs[0].params, { projectKey: 'p-c', projectName: 'Gamma', collapsed: false });
    assert.deepEqual(reqs[1].params, { projectKey: 'p-a', projectName: 'Alpha', expandedMore: true });
    await assert.rejects(() => wsClient.setProjectSidebarState({ projectKey: '', projectName: '', collapsed: true }), /invalid_project_key/);
    await assert.rejects(() => wsClient.setProjectSidebarState({ projectKey: 'p-a' }), /invalid_project_state/);

    // 2. Verify applyLocalProjectSidebarToggle + findProjectMetaForKey + anti-bounce via tapCtrl.handleTapDelta & renderSidebarListView
    const noop = () => {};
    const mkChat = (p, i) => ({ id: `${p}-0000-4000-8000-${String(i).padStart(12, '0')}`, title: `${p}-${i}`, status: 'IDLE', projectId: p, lastModifiedTime: new Date(1700000000000 - i * 1000).toISOString(), waitingSteps: [] });
    const convos = [...Array.from({ length: 6 }, (_, i) => mkChat('p-a', i)), ...Array.from({ length: 2 }, (_, i) => mkChat('p-c', i))];
    const baseProjects = [
      { id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: false },
      { id: 'p-c', name: 'Gamma', collapsed: true, expandedMore: false },
    ];
    const pwaState = {
      selectedId: null, filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'project',
      pinnedCollapsed: false, collapsedProjects: new Set(), expandedProjectGroups: new Set(),
      lastDesktopCollapsed: new Map(), lastDesktopExpanded: new Map(),
      pendingDesktopCollapsed: new Map(), pendingDesktopExpanded: new Map(),
      tapProjects: [], tapSidebarCap: null, sidebarCap: null, conversations: [], snapshots: new Map(), streams: new Map(),
    };
    const tapCtrl = createTapSessionController({
      state: pwaState, alertManager: { observeConversations: noop, markRead: noop, isEnabled: () => false, isIncludeProjectEnabled: () => false, getUnreadIds: () => [] },
      mobileHistory: { bind: noop, enterDetail: noop }, getWorkspaceRefs: () => ({}), getResolvedLayoutMode: () => 'desktop',
      ensureGlobalUiListeners: noop, updateGlobalPreset: noop, setActionNotice: noop, resetCancelConfirm: noop, refreshModels: noop, refreshDecisionInbox: noop,
      renderWorkspace: noop, renderTopStatus: noop, renderStudioPanels: noop, renderFilterChips: noop, renderSidebarProjectsBar: noop, renderSidebarList: noop, renderDetailTimeline: noop, renderDecisionInbox: noop, renderMoreMenu: noop, syncComposerControls: noop,
    });
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { changed: convos, projects: baseProjects, sidebarCap: { enabled: true, maxPerProject: 4, maxTotal: 8 } } });

    assert.deepEqual(sb.findProjectMetaForKey(pwaState.tapProjects, 'Gamma'), { id: 'p-c', key: 'p-c', name: 'Gamma' });
    const listEl = dom.window.document.getElementById('list');
    const rpcCalls = [];
    const render = () => sb.renderSidebarListView({
      state: pwaState, refs: { sidebarList: listEl }, resolvedLayoutMode: 'desktop', onSelectConversation: noop,
      onToggleCollapseProject: (projKey) => {
        const res = sb.applyLocalProjectSidebarToggle({ projects: pwaState.tapProjects, groupKey: projKey, targetSet: pwaState.collapsedProjects, trackerMap: pwaState.lastDesktopCollapsed, pendingMap: pwaState.pendingDesktopCollapsed });
        if (!res) return;
        render();
        rpcCalls.push({ projectKey: res.meta?.key || res.meta?.id || projKey, projectName: res.meta?.name || projKey, collapsed: res.nextVal });
        wsClient.setProjectSidebarState(rpcCalls.at(-1));
      },
      onToggleExpandGroup: (projKey) => {
        const res = sb.applyLocalProjectSidebarToggle({ projects: pwaState.tapProjects, groupKey: projKey, targetSet: pwaState.expandedProjectGroups, trackerMap: pwaState.lastDesktopExpanded, pendingMap: pwaState.pendingDesktopExpanded });
        if (!res) return;
        render();
        rpcCalls.push({ projectKey: res.meta?.key || res.meta?.id || projKey, projectName: res.meta?.name || projKey, expandedMore: res.nextVal });
        wsClient.setProjectSidebarState(rpcCalls.at(-1));
      },
    });
    render();
    const grps = () => Array.from(listEl.querySelectorAll('.rc-proj-group'));
    assert.equal(grps()[1].getAttribute('data-collapsed'), 'true');

    // Toggle collapse on p-c -> sends convo.project.state & arms pending
    grps()[1].querySelector('.rc-proj-group-head').click();
    assert.equal(pwaState.collapsedProjects.has('p-c'), false);
    assert.deepEqual(rpcCalls.at(-1), { projectKey: 'p-c', projectName: 'Gamma', collapsed: false });
    assert.equal(pwaState.pendingDesktopCollapsed.get('p-c')?.value, false);

    // Stale pre-click summaries delta (p-c still collapsed:true) arriving via tapCtrl.handleTapDelta must NOT revert local expand!
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } });
    render();
    assert.equal(pwaState.collapsedProjects.has('p-c'), false, 'anti-bounce ignores stale pre-click collapsed:true delta');
    assert.equal(grps()[1].getAttribute('data-collapsed'), 'false');

    // Confirmation delta (collapsed:false) clears pending; subsequent desktop collapsed:true re-syncs
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: [baseProjects[0], { id: 'p-c', name: 'Gamma', collapsed: false, expandedMore: false }] } });
    assert.equal(pwaState.pendingDesktopCollapsed.has('p-c'), false, 'matching desktop delta clears pending');
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } });
    assert.equal(pwaState.collapsedProjects.has('p-c'), true, 'subsequent desktop toggle syncs normally');

    // Toggle Show more on p-a -> sends expandedMore:true, stale expandedMore:false ignored, confirmation clears pending
    grps()[0].querySelector('.rc-proj-show-more').click();
    assert.equal(pwaState.expandedProjectGroups.has('p-a'), true);
    assert.deepEqual(rpcCalls.at(-1), { projectKey: 'p-a', projectName: 'Alpha', expandedMore: true });
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: baseProjects } });
    assert.equal(pwaState.expandedProjectGroups.has('p-a'), true, 'anti-bounce ignores stale expandedMore:false delta');
    tapCtrl.handleTapDelta({ kind: 'summaries', data: { projects: [{ id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: true }, baseProjects[1]] } });
    assert.equal(pwaState.pendingDesktopExpanded.has('p-a'), false);

    // Expired pending entry is discarded and desktop value applies
    sb.markPendingDesktopSync(pwaState.pendingDesktopExpanded, ['p-a', 'Alpha'], true, 1);
    await new Promise((r) => setTimeout(r, 15));
    sb.reconcileDesktopSidebarState({
      projects: baseProjects,
      collapsedSet: pwaState.collapsedProjects,
      expandedSet: pwaState.expandedProjectGroups,
      lastDesktopCollapsed: pwaState.lastDesktopCollapsed,
      lastDesktopExpanded: pwaState.lastDesktopExpanded,
      pendingCollapsed: pwaState.pendingDesktopCollapsed,
      pendingExpanded: pwaState.pendingDesktopExpanded,
    });
    assert.equal(pwaState.pendingDesktopExpanded.has('p-a'), false);
    assert.equal(pwaState.expandedProjectGroups.has('p-a'), false, 'expired pending allows desktop value to apply');
  } finally {
    wsClient?.dispose?.();
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.WebSocket = prevWs;
    globalThis.fetch = prevFetch;
  }
});

test('AGY Desktop convo.project.state: sidebar-projects control, remote-tap invoke + fallback & ws-server RBAC', async () => {
  const { createSidebarProjectsModule } = await import(pathToFileURL(path.join(REPO, 'user/src/modules/sidebar-projects.mjs')).href);
  const { createRemoteTapModule } = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap.mjs')).href);
  const { createWsServer } = await import(pathToFileURL(path.join(REPO, 'remote/gateway/ws-server.mjs')).href);
  const http = await import('node:http');
  const net = await import('node:net');
  const crypto = await import('node:crypto');

  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div><div class="sb-grand"><div class="sb-parent"><div class="sb-scroll"><div class="sb-list" data-ag-cut-idx="1"></div></div></div></div></body></html>',
    { url: 'http://localhost/' }
  );
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevLs = globalThis.localStorage;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proj-state-'));
  let wsServer = null;
  let httpServer = null;
  const openSockets = [];
  let sbp = null;
  let tap = null;
  try {
    const noop = () => {};
    const nowSec = Math.floor(Date.now() / 1000);
    const summaries = {};
    const byProject = { 'p-a': [], 'p-b': [] };
    for (let i = 0; i < 6; i += 1) {
      const cid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      summaries[cid] = { summary: `Alpha chat ${i}`, lastModifiedTime: new Date((nowSec - i * 10) * 1000).toISOString(), status: 'IDLE' };
      byProject['p-a'].push(cid);
    }
    const bCid = '00000000-0000-4000-8000-000000000099';
    summaries[bCid] = { summary: 'Beta chat 1', lastModifiedTime: new Date((nowSec - 100) * 1000).toISOString(), status: 'IDLE' };
    byProject['p-b'].push(bCid);

    const storeState = {
      sidebarProjects: {
        projects: [
          { id: 'p-a', name: 'Alpha', folderUris: ['file:///C:/repo/alpha'], archived: false },
          { id: 'p-b', name: 'Beta', folderUris: ['file:///C:/repo/beta'], archived: false },
        ],
      },
      trajectorySummaries: { summaries, indexes: { byProject } },
    };
    const sbEl = dom.window.document.querySelector('.sb-scroll');
    const bindings = { sidebar: sbEl };
    dom.window.document.getElementById('root').__reactContainer$t = {
      memoizedProps: {
        store: { getState: () => storeState, subscribe: () => noop },
        lsClient: { sendUserCascadeMessage: noop, handleCascadeUserInteraction: noop, createAgentStateProviderForConvo: noop, getCascadeTrajectory: noop },
      },
    };

    const tapEvents = [];
    dom.window.__agRemoteTapEvent = (raw) => tapEvents.push(JSON.parse(raw));
    tap = createRemoteTapModule({ state: { disposed: false } });
    assert.equal(dom.window.__agRemoteTap.enable({ token: 'tok-proj-1', throttleMs: 100 }).ok, true);

    let scheduleCount = 0;
    sbp = createSidebarProjectsModule({
      FEAT: { i18n: true, projects: false, folderStatus: false },
      L: (zh) => zh,
      docRoot: dom.window.document.documentElement,
      state: { disposed: false },
      escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      frame: (fn) => setTimeout(fn, 0),
      hooks: {
        getSidebarListHost: (sb) => ({ host: sb?.parentElement, container: sb?.parentElement?.parentElement }),
        isSidebarVisibleSummary: () => true,
        isSummaryPinned: () => false,
        scheduleSidebarSync: () => { scheduleCount += 1; sbp.sync(bindings, storeState, '', true); },
      },
    });
    assert.equal(sbp.sync(bindings, storeState, '', true), true);
    assert.equal(typeof dom.window.__agySidebarProjectControl?.setProjectState, 'function');

    // 1. Direct __agySidebarProjectControl: exact key, case-insensitive name, normalized Windows path
    const r1 = dom.window.__agySidebarProjectControl.setProjectState({ projectKey: 'p-b', collapsed: true });
    assert.deepEqual(r1, { ok: true, projectKey: 'p-b', collapsed: true, expandedMore: false });
    assert.ok(scheduleCount >= 1);
    assert.equal(dom.window.document.querySelector('[data-ag-sbp-proj-toggle="p-b"]')?.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('agy_sbp_collapsed_v1') || '[]'), ['p-b']);

    const r2 = dom.window.__agySidebarProjectControl.setProjectState({ projectName: 'beta', collapsed: false });
    assert.deepEqual(r2, { ok: true, projectKey: 'p-b', collapsed: false, expandedMore: false });
    assert.equal(dom.window.document.querySelector('[data-ag-sbp-proj-toggle="p-b"]')?.getAttribute('aria-expanded'), 'true');

    const r3 = dom.window.__agySidebarProjectControl.setProjectState({ projectKey: 'C:\\repo\\alpha\\', expandedMore: true });
    assert.deepEqual(r3, { ok: true, projectKey: 'p-a', collapsed: false, expandedMore: true });
    assert.equal(dom.window.document.querySelectorAll('[data-proj-id="p-a"] .ag-sbp-row').length, 6);
    assert.ok(dom.window.document.querySelector('[data-ag-sbp-less-proj="p-a"]'));

    // 2. remote-tap invoke('convo.project.state') updates mounted control & flushes summaries immediately
    tapEvents.length = 0;
    const invBadKey = await dom.window.__agRemoteTap.invoke('convo.project.state', { collapsed: true });
    assert.equal(invBadKey.ok, false);
    const invBadState = await dom.window.__agRemoteTap.invoke('convo.project.state', { projectKey: 'p-b' });
    assert.equal(invBadState.ok, false);

    const invOk = await dom.window.__agRemoteTap.invoke('convo.project.state', { projectKey: 'p-b', projectName: 'Beta', collapsed: true });
    assert.equal(invOk.ok, true);
    assert.equal(invOk.collapsed, true);
    const sumEvt = tapEvents.filter((e) => e.kind === 'summaries').at(-1);
    assert.equal(sumEvt?.data?.projects?.find((p) => p.id === 'p-b')?.collapsed, true);

    // 3. Fallback when __agySidebarProjectControl is unmounted updates localStorage agy_sbp_collapsed_v1
    sbp.dispose();
    sbp = null;
    delete dom.window.__agySidebarProjectState;
    dom.window.localStorage.setItem('agy_sbp_collapsed_v1', '[]');
    const invFb = await dom.window.__agRemoteTap.invoke('convo.project.state', { projectName: 'Alpha', collapsed: true });
    assert.equal(invFb.ok, true);
    assert.equal(invFb.projectKey, 'p-a');
    assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('agy_sbp_collapsed_v1') || '[]'), ['p-a']);

    // 4. ws-server RBAC & param validation for convo.project.state
    const devices = new Map([
      ['dev-obs', { deviceId: 'dev-obs', role: 'observe', name: 'Obs' }],
      ['dev-steer', { deviceId: 'dev-steer', role: 'steer', name: 'Steer' }],
    ]);
    const udsCalls = [];
    wsServer = createWsServer({
      remoteDir: tmpDir,
      transportGuard: { verifyUpgrade: async () => ({ ok: true, edge: false }), getClientKey: () => '127.0.0.1' },
      auth: { gatewayFingerprint: 'fp-ux', getActiveDevice: (id) => devices.get(id) || null, verifyHello: (p) => ({ ok: true, device: devices.get(p.deviceId) }) },
      udsClient: {
        request: async (method, params, opts) => {
          udsCalls.push({ method, params, opts });
          if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 1 };
          if (method === 'convo.list') return { conversations: [], projects: [] };
          return { ok: true, ...params };
        },
      },
      pingIntervalMs: 0,
      revocationCheckMs: 0,
    });
    httpServer = http.createServer();
    httpServer.on('upgrade', (req, sock, head) => wsServer.handleUpgrade(req, sock, head));
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = httpServer.address().port;

    const makeMaskedFrame = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const mask = crypto.randomBytes(4);
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
      const hdr = payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length])
        : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      return Buffer.concat([hdr, mask, masked]);
    };

    const connectWs = (deviceId) => new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      openSockets.push(sock);
      let buf = Buffer.alloc(0);
      let upgraded = false;
      const waiters = [];
      const inbox = [];
      const flushFrames = () => {
        while (buf.length >= 2) {
          const op = buf[0] & 0x0f;
          const b1 = buf[1];
          let len = b1 & 0x7f, hdr = 2;
          if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); hdr = 4; }
          if (buf.length < hdr + len) break;
          const payload = buf.subarray(hdr, hdr + len);
          buf = buf.subarray(hdr + len);
          if (op === 0x8) continue;
          const msg = JSON.parse(payload.toString('utf8'));
          if (waiters.length) waiters.shift()(msg);
          else inbox.push(msg);
        }
      };
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          upgraded = true;
          buf = buf.subarray(idx + 4);
          sock.write(makeMaskedFrame({ type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: 'n1', signature: 'sig', lastSeq: 0, lastEpoch: '' }));
        }
        flushFrames();
      });
      sock.on('error', reject);
      const nextMsg = () => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((res) => waiters.push(res)));
      nextMsg().then((w) => {
        assert.equal(w.type, 'welcome');
        resolve({
          rpc: (reqId, method, params) => {
            sock.write(makeMaskedFrame({ type: 'req', reqId, method, params }));
            return nextMsg();
          },
        });
      }).catch(reject);
    });

    const obs = await connectWs('dev-obs');
    const steer = await connectWs('dev-steer');
    const obsRes = await obs.rpc('r-obs', 'convo.project.state', { projectKey: 'p-b', collapsed: true });
    assert.equal(obsRes.ok, false);
    assert.equal(obsRes.error, 'forbidden_role_observe');

    const badSteer = await steer.rpc('r-bad', 'convo.project.state', { projectKey: 'p-b' });
    assert.equal(badSteer.ok, false);
    assert.equal(badSteer.error, 'invalid_project_state');

    const okSteer = await steer.rpc('r-ok', 'convo.project.state', { projectKey: 'p-b', projectName: 'Beta', collapsed: false, expandedMore: true });
    assert.equal(okSteer.ok, true);
    const forwarded = udsCalls.find((c) => c.method === 'convo.project.state');
    assert.deepEqual(forwarded, {
      method: 'convo.project.state',
      params: { projectKey: 'p-b', projectName: 'Beta', collapsed: false, expandedMore: true },
      opts: { timeoutMs: 15000, write: true },
    });
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    wsServer?.close?.();
    httpServer?.closeAllConnections?.();
    await new Promise((r) => (httpServer ? httpServer.close(() => r()) : r()));
    sbp?.dispose?.();
    tap?.dispose?.();
    dom.window.close();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AGY rapid folder toggle: ws-server exempt UI-state RPCs + createProjectSidebarSyncer coalescing, inFlight lock & retry', async () => {
  const { createWsServer } = await import(pathToFileURL(path.join(REPO, 'remote/gateway/ws-server.mjs')).href);
  const { createAuditLogger } = await import(pathToFileURL(path.join(REPO, 'remote/gateway/audit.mjs')).href);
  const sb = await import(pathToFileURL(path.join(REPO, 'remote/pwa/src/sidebar-view.mjs')).href);
  const http = await import('node:http');
  const net = await import('node:net');
  const crypto = await import('node:crypto');

  // 1. ws-server: 130 consecutive convo.project.state writes in <1s succeed (exempt from rate limit & concurrency cap), enforce observe RBAC, and leave convo.send quota intact
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ui-bucket-')));
  const openSockets = [];
  let wsServer = null;
  let httpServer = null;
  let syncer = null;
  let retrySyncer = null;
  let stepSyncer = null;
  try {
    const audit = createAuditLogger({ remoteDir: tmpDir });
    const devices = new Map([
      ['dev-obs', { deviceId: 'dev-obs', role: 'observe', name: 'Obs' }],
      ['dev-steer', { deviceId: 'dev-steer', role: 'steer', name: 'Steer' }],
    ]);
    wsServer = createWsServer({
      remoteDir: tmpDir,
      audit,
      maxWritesPerMinute: 5,
      maxConcurrentWrites: 2,
      transportGuard: { verifyUpgrade: async () => ({ ok: true, edge: false }), getClientKey: () => '127.0.0.1' },
      auth: { gatewayFingerprint: 'fp-burst', getActiveDevice: (id) => devices.get(id) || null, verifyHello: (p) => ({ ok: true, device: devices.get(p.deviceId) }) },
      udsClient: {
        request: async (method, params) => {
          if (method === 'bridge.health') return { ok: true, hostAttached: true, globalPreset: 1 };
          if (method === 'convo.list') return { conversations: [], projects: [] };
          await new Promise((r) => setTimeout(r, 4));
          return { ok: true, ...params };
        },
      },
      pingIntervalMs: 0,
      revocationCheckMs: 0,
    });
    httpServer = http.createServer();
    httpServer.on('upgrade', (req, sock, head) => wsServer.handleUpgrade(req, sock, head));
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = httpServer.address().port;

    const makeFrame = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const mask = crypto.randomBytes(4);
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
      const hdr = payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length])
        : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      return Buffer.concat([hdr, mask, masked]);
    };

    const connectWs = (deviceId) => new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      openSockets.push(sock);
      let buf = Buffer.alloc(0);
      let upgraded = false;
      const byReqId = new Map();
      const pending = new Map();
      const welcomeWaiters = [];
      const flush = () => {
        while (buf.length >= 2) {
          const op = buf[0] & 0x0f;
          let len = buf[1] & 0x7f, hdr = 2;
          if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); hdr = 4; }
          if (buf.length < hdr + len) break;
          const payload = buf.subarray(hdr, hdr + len);
          buf = buf.subarray(hdr + len);
          if (op === 0x8) continue;
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.type === 'welcome' && welcomeWaiters.length) {
            welcomeWaiters.shift()(msg);
          } else if (msg.type === 'res' && msg.reqId !== undefined) {
            const w = pending.get(msg.reqId);
            if (w) { pending.delete(msg.reqId); w(msg); }
            else byReqId.set(msg.reqId, msg);
          }
        }
      };
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          upgraded = true;
          buf = buf.subarray(idx + 4);
          sock.write(makeFrame({ type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: 'n-ui', signature: 'sig', lastSeq: 0, lastEpoch: '' }));
        }
        flush();
      });
      sock.on('close', () => { for (const [, w] of pending) w({ ok: false, error: 'socket_closed' }); pending.clear(); });
      sock.on('error', reject);
      new Promise((res) => welcomeWaiters.push(res)).then(() => {
        resolve({
          rpc: (reqId, method, params) => new Promise((res) => {
            if (byReqId.has(reqId)) { const m = byReqId.get(reqId); byReqId.delete(reqId); return res(m); }
            pending.set(reqId, res);
            sock.write(makeFrame({ type: 'req', reqId, method, params }));
          }),
        });
      }).catch(reject);
    });

    const obs = await connectWs('dev-obs');
    const steer = await connectWs('dev-steer');
    const obsRes = await obs.rpc('obs-ui', 'convo.project.state', { projectKey: 'p-a', collapsed: true });
    assert.equal(obsRes.ok, false);
    assert.equal(obsRes.error, 'forbidden_role_observe');

    const t0 = Date.now();
    const burst = await Promise.all(
      Array.from({ length: 130 }, (_, i) => steer.rpc(`ui-${i}`, 'convo.project.state', { projectKey: 'p-a', projectName: 'Alpha', collapsed: i % 2 === 0 }))
    );
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(burst.filter((r) => r.ok).length, 130, `all 130 UI-state writes must succeed: ${JSON.stringify(burst.filter((r) => !r.ok))}`);
    const uiAudits = audit.readTail(200).filter((e) => e.event === 'remote_write' && e.method === 'convo.project.state');
    assert.equal(uiAudits.length, 130, 'audit logging must still record UI-state writes');
    assert.equal(audit.readTail(200).some((e) => e.event === 'ws_write_rate_limited' && e.method === 'convo.project.state'), false);

    // convo.send still has full 5/min quota available, and rate limits at #6 while UI-state still works
    const cid = '11111111-1111-4111-8111-111111111111';
    for (let i = 0; i < 5; i += 1) {
      const s = await steer.rpc(`send-${i}`, 'convo.send', { cascadeId: cid, text: `msg-${i}`, idempotencyKey: `k-ui-send-${i}`, turboWriteConfirmed: true });
      assert.equal(s.ok, true, `send-${i} should not be exhausted by UI-state burst`);
    }
    const over = await steer.rpc('send-over', 'convo.send', { cascadeId: cid, text: 'over', idempotencyKey: 'k-ui-send-over', turboWriteConfirmed: true });
    assert.equal(over.error, 'write_rate_limited');
    const extraUi = await steer.rpc('ui-after', 'convo.project.state', { projectKey: 'p-a', collapsed: true });
    assert.equal(extraUi.ok, true);

    // 2. createProjectSidebarSyncer + reconcileDesktopSidebarState: true->false->true->false coalesces to 2 RPCs & locks inFlight
    const collapsedSet = new Set();
    const expandedSet = new Set();
    const lastDesktopCollapsed = new Map([['p-a', false], ['Alpha', false]]);
    const lastDesktopExpanded = new Map();
    const pendingCollapsed = new Map();
    const pendingExpanded = new Map();
    const sentPayloads = [];
    const settled = [];
    let deferred1 = null;
    let deferred2 = null;
    syncer = sb.createProjectSidebarSyncer({
      pendingCollapsed,
      pendingExpanded,
      sendFn: (payload) => {
        sentPayloads.push(payload);
        if (sentPayloads.length === 1) return new Promise((r) => { deferred1 = r; });
        if (sentPayloads.length === 2) return new Promise((r) => { deferred2 = r; });
        return Promise.resolve({ ok: true, ...payload });
      },
      onSettledProjects: (res, job) => settled.push({ res, job }),
    });

    // Rapid burst: true -> false -> true -> false while RPC #1 is in flight
    const enqueueToggle = (targetVal, key = 'p-a') => {
      if (targetVal) { collapsedSet.add('p-a'); collapsedSet.add('Alpha'); }
      else { collapsedSet.delete('p-a'); collapsedSet.delete('Alpha'); }
      syncer.enqueue({ key, keys: ['p-a', 'Alpha'], field: 'collapsed', targetVal, payload: { projectKey: 'p-a', projectName: 'Alpha', collapsed: targetVal } });
    };
    enqueueToggle(true);
    assert.equal(sentPayloads.length, 1);
    assert.equal(pendingCollapsed.get('p-a')?.inFlight, true);

    enqueueToggle(false);
    enqueueToggle(true, 'Alpha'); // alternate key resolves to same slot!
    // While seq=3 (true) is queued and RPC #1 is in flight, a stale C1(true) echo must NOT clear pending early!
    sb.reconcileDesktopSidebarState({
      projects: [{ id: 'p-a', name: 'Alpha', collapsed: true, expandedMore: false }],
      collapsedSet, expandedSet, lastDesktopCollapsed, lastDesktopExpanded, pendingCollapsed, pendingExpanded,
    });
    assert.equal(pendingCollapsed.has('p-a'), true, 'inFlight lock prevents early delete on matching stale C1(true) echo');

    enqueueToggle(false);
    assert.equal(sentPayloads.length, 1, 'clicks 2..4 coalesce in slot while RPC #1 is in flight');

    // Resolve RPC #1 (true) -> ignored, immediately dispatches final state false (RPC #2)
    deferred1({ ok: true, collapsed: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(settled.length, 0, 'stale RPC #1 result ignored');
    assert.equal(sentPayloads.length, 2, 'coalesced to leading true + final false');
    assert.equal(sentPayloads[1].collapsed, false);
    assert.equal(pendingCollapsed.get('p-a')?.inFlight, true);

    // Resolve RPC #2 (false) -> settles, transitions inFlight to false, and desktop confirmation clears pending
    deferred2({ ok: true, collapsed: false });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(settled.length, 1);
    assert.equal(settled[0].job.targetVal, false);
    assert.equal(pendingCollapsed.get('p-a')?.inFlight, false);
    sb.reconcileDesktopSidebarState({
      projects: [{ id: 'p-a', name: 'Alpha', collapsed: false, expandedMore: false }],
      collapsedSet, expandedSet, lastDesktopCollapsed, lastDesktopExpanded, pendingCollapsed, pendingExpanded,
    });
    assert.equal(pendingCollapsed.has('p-a'), false);
    assert.equal(collapsedSet.has('p-a'), false);

    // 3. Transient failure auto-retries while holding inFlight lock, then converges
    const retryPending = new Map();
    const retryCollapsed = new Set(['p-r']);
    const retryTracker = new Map([['p-r', false]]);
    let attempts = 0;
    const retrySettled = [];
    retrySyncer = sb.createProjectSidebarSyncer({
      pendingCollapsed: retryPending,
      retryDelayMs: 25,
      maxRetries: 2,
      sendFn: async (payload) => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient_net');
        return { ok: true, ...payload };
      },
      onSettledProjects: (res) => retrySettled.push(res),
    });
    retrySyncer.enqueue({ key: 'p-r', keys: ['p-r'], field: 'collapsed', targetVal: true, payload: { projectKey: 'p-r', collapsed: true } });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(attempts, 1);
    assert.equal(retryPending.get('p-r')?.inFlight, true, 'pending stays inFlight during retry backoff');
    sb.reconcileDesktopSidebarState({
      projects: [{ id: 'p-r', name: 'RetryRepo', collapsed: false }],
      collapsedSet: retryCollapsed, expandedSet, lastDesktopCollapsed: retryTracker, lastDesktopExpanded, pendingCollapsed: retryPending,
    });
    assert.equal(retryCollapsed.has('p-r'), true, 'stale desktop false ignored during retry backoff');
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(attempts, 2);
    assert.equal(retrySettled.length, 1);
    assert.equal(retryPending.get('p-r')?.inFlight, false);

    // 4. isStep: true preserves multiple step clicks without coalescing
    const stepCalls = [];
    let stepDeferred = null;
    stepSyncer = sb.createProjectSidebarSyncer({
      pendingLimit: new Map(),
      sendFn: (payload) => {
        stepCalls.push(payload);
        if (stepCalls.length === 1) return new Promise((r) => { stepDeferred = r; });
        return Promise.resolve({ ok: true, step: stepCalls.length });
      },
    });
    stepSyncer.enqueue({ key: 'p-s', keys: ['p-s'], field: 'visibleLimit', targetVal: 15, isStep: true, payload: { step: 1 } });
    stepSyncer.enqueue({ key: 'p-s', keys: ['p-s'], field: 'visibleLimit', targetVal: 25, isStep: true, payload: { step: 2 } });
    stepSyncer.enqueue({ key: 'p-s', keys: ['p-s'], field: 'visibleLimit', targetVal: 35, isStep: true, payload: { step: 3 } });
    stepDeferred({ ok: true, step: 1 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stepCalls.length, 3, 'isStep:true must preserve all 3 clicks');
  } finally {
    syncer?.dispose?.();
    retrySyncer?.dispose?.();
    stepSyncer?.dispose?.();
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    wsServer?.close?.();
    httpServer?.closeAllConnections?.();
    await new Promise((r) => (httpServer ? httpServer.close(() => r()) : r()));
    await new Promise((r) => setTimeout(r, 25));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sendNativeNotification uses notifyWithEngine with legacy codex:<id> fallback, parseFocusTarget, ?focus= cleanup & KeepAlive codex: compatibility', async () => {
  const nativeBridge = await import('../remote/pwa/src/native-bridge.mjs');
  const mobEnh = await import('../remote/pwa/src/mobile-enhancements.mjs');

  assert.deepEqual(nativeBridge.parseFocusTarget('thr-1', 'codex'), { engine: 'codex', id: 'thr-1' });
  assert.deepEqual(nativeBridge.parseFocusTarget('codex:thr-1'), { engine: 'codex', id: 'thr-1' });
  assert.deepEqual(nativeBridge.parseFocusTarget('agy:11111111-1111-4111-8111-111111111111'), { engine: 'agy', id: '11111111-1111-4111-8111-111111111111' });
  assert.deepEqual(nativeBridge.parseFocusTarget('codex:thr-1', 'agy'), { engine: 'agy', id: 'thr-1' });

  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/?keep=1&focus=codex%3Athr-9#hash1' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    // 1. Modern APK bridge with notifyWithEngine
    const modernCalls = [];
    const legacyCalls = [];
    dom.window.__agyNative = {
      isNative: () => true,
      notifyWithEngine: (...args) => modernCalls.push(args),
      notify: (...args) => legacyCalls.push(args),
    };
    assert.equal(nativeBridge.sendNativeNotification({ title: 'Done', body: 'Body', tag: 'codex-done-thr-1', category: 'completed', cascadeId: 'codex:thr-1', engine: 'codex' }), true);
    assert.deepEqual(modernCalls, [['Done', 'Body', 'codex-done-thr-1', 'completed', 'thr-1', 'codex']]);
    assert.equal(legacyCalls.length, 0);

    // 2. Legacy v1.8.19 APK without notifyWithEngine -> prefixes codex:<id>, preserves bare id for agy
    delete dom.window.__agyNative.notifyWithEngine;
    assert.equal(nativeBridge.sendNativeNotification({ title: 'Done', body: 'Body', tag: 'codex-done-thr-2', category: 'completed', cascadeId: 'thr-2', engine: 'codex' }), true);
    assert.equal(nativeBridge.sendNativeNotification({ title: 'Wait', body: 'Body', tag: 'agy-wait-cid-1', category: 'approval', cascadeId: 'cid-1', engine: 'agy' }), true);
    assert.deepEqual(legacyCalls, [
      ['Done', 'Body', 'codex-done-thr-2', 'completed', 'codex:thr-2'],
      ['Wait', 'Body', 'agy-wait-cid-1', 'approval', 'cid-1'],
    ]);

    // 3. bindNativeAndroidBridge dispatches ?focus= once and strips ?focus via history.replaceState
    const focused = [];
    const dispose = nativeBridge.bindNativeAndroidBridge({
      onFocusConversation: (id, engine) => focused.push({ id, engine }),
    });
    assert.deepEqual(focused, [{ id: 'thr-9', engine: 'codex' }]);
    assert.equal(dom.window.location.search, '?keep=1');
    assert.equal(dom.window.location.hash, '#hash1');
    dispose();

    // 4. KeepAlive compatibility when Codex threads are present
    const kaMixed = mobEnh.buildKeepAliveState({
      wsStatus: 'connected',
      conversations: [],
      codex: {
        threads: [
          { id: 'thr-busy', title: 'Running', turnActive: true, lastModifiedTime: 1700000020000 },
          { id: 'thr-unread', title: 'Unread', turnActive: false, unread: true, lastModifiedTime: 1700000010000 },
        ],
      },
    });
    assert.equal(kaMixed.runningCount, 1);
    assert.equal(kaMixed.unreadCount, 1);
    assert.equal(kaMixed.firstRunningId, 'codex:thr-busy');
    assert.equal(kaMixed.firstUnreadId, 'codex:thr-unread');
  } finally {
    delete dom.window.__agyNative;
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('ws-server watcherOnly welcome includes codexThreads/codexProjects/codexInbox and passes codex deltas without blocking AGY welcome', async () => {
  const { createWsServer } = await import(pathToFileURL(path.join(REPO, 'remote/gateway/ws-server.mjs')).href);
  const http = await import('node:http');
  const net = await import('node:net');
  const crypto = await import('node:crypto');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-watcher-codex-'));
  const openSockets = [];
  let wsServer = null;
  let httpServer = null;
  let emitCodexDelta = () => {};
  try {
    const devices = new Map([
      ['dev-watch', { deviceId: 'dev-watch', role: 'observe', name: 'Watcher' }],
      ['dev-ui', { deviceId: 'dev-ui', role: 'steer', name: 'UI' }],
    ]);
    let listThreadsImpl = async () => ({
      ok: true,
      projects: [{ id: 'cp-1', name: 'CodexApp' }],
      threads: [
        { id: 'thr-1', title: 'Codex Thread', projectId: 'cp-1', projectName: 'CodexApp', status: 'RUNNING', turnActive: true, isRunning: true, unread: false, lastModifiedTime: 1700000005000 },
        { id: 'thr-arch', title: 'Archived', archived: true },
      ],
    });
    const mockCodexAdapter = {
      getStatus: () => ({ connected: true, hostAttached: true }),
      listThreads: (opts) => listThreadsImpl(opts),
      listInbox: () => ({
        ok: true,
        items: [
          { id: 'req-1', threadId: 'thr-1', kind: 'approval', state: 'pending', title: 'Run cmd', summary: 'npm test' },
          { id: 'req-old', threadId: 'thr-1', kind: 'approval', state: 'answered', title: 'Old', summary: 'done' },
        ],
      }),
      onDelta: (fn) => { emitCodexDelta = fn; return () => {}; },
    };
    wsServer = createWsServer({
      remoteDir: tmpDir,
      codexAdapter: mockCodexAdapter,
      transportGuard: { verifyUpgrade: async () => ({ ok: true, edge: false }), getClientKey: () => '127.0.0.1' },
      auth: {
        gatewayFingerprint: 'fp-wc',
        getActiveDevice: (id) => devices.get(id) || null,
        verifyHello: (p) => ({ ok: true, watcherOnly: p.watcher === true, device: devices.get(p.deviceId) }),
      },
      udsClient: {
        request: async (method) => (method === 'bridge.health' ? { ok: true, hostAttached: true, globalPreset: 1 } : { conversations: [], projects: [] }),
      },
      pingIntervalMs: 0,
      revocationCheckMs: 0,
    });
    httpServer = http.createServer();
    httpServer.on('upgrade', (req, sock, head) => wsServer.handleUpgrade(req, sock, head));
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = httpServer.address().port;

    const makeFrame = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const mask = crypto.randomBytes(4);
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
      const hdr = payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length])
        : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      return Buffer.concat([hdr, mask, masked]);
    };

    const connectClient = (deviceId, watcher) => new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      openSockets.push(sock);
      let buf = Buffer.alloc(0);
      let upgraded = false;
      const frames = [];
      let welcomeResolve = null;
      const welcomeP = new Promise((res) => { welcomeResolve = res; });
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          upgraded = true;
          buf = buf.subarray(idx + 4);
          sock.write(makeFrame({ type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: 'n-wc', signature: 'sig', lastSeq: 0, lastEpoch: '', watcher }));
        }
        while (buf.length >= 2) {
          const op = buf[0] & 0x0f;
          let len = buf[1] & 0x7f, hdr = 2;
          if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); hdr = 4; }
          if (buf.length < hdr + len) break;
          const payload = buf.subarray(hdr, hdr + len);
          buf = buf.subarray(hdr + len);
          if (op === 0x8) continue;
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.type === 'welcome' && welcomeResolve) { const r = welcomeResolve; welcomeResolve = null; r(msg); }
          else frames.push(msg);
        }
      });
      sock.on('error', reject);
      welcomeP.then((welcome) => resolve({ welcome, frames })).catch(reject);
    });

    const watcherConn = await connectClient('dev-watch', true);
    assert.deepEqual(watcherConn.welcome.codexProjects, [{ id: 'cp-1', name: 'CodexApp' }]);
    assert.deepEqual(watcherConn.welcome.codexInbox, [
      { id: 'req-1', threadId: 'thr-1', kind: 'approval', state: 'pending', title: 'Run cmd', summary: 'npm test' },
    ]);
    assert.deepEqual(watcherConn.welcome.codexThreads, [
      { id: 'thr-1', title: 'Codex Thread', projectId: 'cp-1', projectName: 'CodexApp', status: 'RUNNING', turnActive: true, isRunning: true, waitingCount: 1, unread: false, lastModifiedTime: 1700000005000 },
    ]);

    // Non-watcher UI client welcome omits codexThreads
    const uiConn = await connectClient('dev-ui', false);
    assert.equal('codexThreads' in uiConn.welcome, false);

    // Watcher receives codex_summaries/turn/inbox/projects and filters out codex_stream/codex_usage
    emitCodexDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', delta: 'hi' } });
    emitCodexDelta({ kind: 'codex_usage', data: { threadId: 'thr-1' } });
    emitCodexDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-1', status: 'IDLE' }] } });
    emitCodexDelta({ kind: 'codex_turn', data: { threadId: 'thr-1', phase: 'completed' } });
    emitCodexDelta({ kind: 'codex_inbox', data: { upsert: [{ id: 'req-2' }] } });
    emitCodexDelta({ kind: 'codex_projects', data: { projects: [{ id: 'cp-1', name: 'CodexApp' }] } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      watcherConn.frames.map((f) => f.kind),
      ['codex_summaries', 'codex_turn', 'codex_inbox', 'codex_projects']
    );

    // Hanging codexAdapter must not block AGY welcome
    listThreadsImpl = () => new Promise(() => {});
    const t0 = Date.now();
    const fastFallbackConn = await connectClient('dev-watch', true);
    assert.ok(Date.now() - t0 < 2000, 'AGY welcome must not hang when codexAdapter is slow');
    assert.deepEqual(fastFallbackConn.welcome.codexThreads, []);
  } finally {
    for (const s of openSockets) { try { s.destroy(); } catch {} }
    wsServer?.close?.();
    httpServer?.closeAllConnections?.();
    await new Promise((r) => (httpServer ? httpServer.close(() => r()) : r()));
    await new Promise((r) => setTimeout(r, 25));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
