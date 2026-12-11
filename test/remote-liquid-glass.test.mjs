import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import {
  STORAGE_KEYS,
  applyLiquidGlassPref,
  createMoreMenuController,
  readInitialAppearancePrefs,
  saveComposerFooterVis,
} from '../remote/pwa/src/mobile-enhancements.mjs';
import { renderMobileMoreMenu } from '../remote/pwa/src/studio-panel.mjs';
import { renderFilterChipsView, renderSidebarListView } from '../remote/pwa/src/sidebar-view.mjs';
import {
  computeRemoteInboxBadgeCount,
  dismissRemoteInboxItem,
  renderDecisionInboxView,
  restoreRemoteInboxDismissals,
} from '../remote/pwa/src/inbox-view.mjs';
import {
  BUILTIN_WALLPAPERS,
  VISUAL_THEME_PACKS,
  WALLPAPER_STORAGE_KEYS,
  applyAppearanceTuning,
  applyLiquidGlassLevel,
  applyProjectGapPref,
  applyWallpaperPrefs,
  backfillCustomThemes,
  deleteCustomTheme,
  formatCustomThemeDesc,
  getVisualThemePack,
  matchCustomTheme,
  matchVisualThemePack,
  normalizeComposerFooter,
  normalizeLayoutPref,
  normalizeListStyle,
  readActiveCustomThemeId,
  readCustomThemes,
  readInitialAppearanceTuning,
  readInitialProjectGap,
  readInitialWallpaperPrefs,
  sanitizeCustomWallpaperUrl,
  saveCustomTheme,
  writeActiveCustomThemeId,
  writeAppearanceTuning,
  writeProjectGap,
  writeWallpaperPrefs,
} from '../remote/pwa/src/wallpaper.mjs';
import { resolveStaticFile } from '../remote/gateway/transport.mjs';

test('liquid glass preference defaults to on, persists under ui.liquidGlass, and degrades on reduced transparency or missing CSS.supports', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevCSS = globalThis.CSS;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  let reducedTransparency = false;
  let supportsBlur = true;
  dom.window.matchMedia = (q) => ({
    matches: q.includes('prefers-reduced-transparency') ? reducedTransparency : q.includes('prefers-color-scheme: dark'),
    addEventListener() {},
    removeEventListener() {},
  });
  globalThis.CSS = {
    supports: () => supportsBlur,
  };

  try {
    assert.equal(STORAGE_KEYS.liquidGlass, 'ui.liquidGlass');
    const init = readInitialAppearancePrefs();
    assert.equal(init.liquidGlassPref, true);

    const onRes = applyLiquidGlassPref(true);
    assert.equal(onRes.wanted, true);
    assert.equal(onRes.on, true);
    assert.equal(dom.window.document.documentElement.getAttribute('data-glass'), 'on');

    const offRes = applyLiquidGlassPref(false);
    assert.equal(offRes.wanted, false);
    assert.equal(offRes.on, false);
    assert.equal(dom.window.document.documentElement.getAttribute('data-glass'), 'off');

    // Reduced transparency forces data-glass="off" while preserving wanted=true
    reducedTransparency = true;
    const redRes = applyLiquidGlassPref(true);
    assert.equal(redRes.wanted, true);
    assert.equal(redRes.on, false);
    assert.equal(dom.window.document.documentElement.getAttribute('data-glass'), 'off');

    // Unsupported backdrop-filter also forces data-glass="off"
    reducedTransparency = false;
    supportsBlur = false;
    const unsupRes = applyLiquidGlassPref(true);
    assert.equal(unsupRes.wanted, true);
    assert.equal(unsupRes.on, false);
    assert.equal(dom.window.document.documentElement.getAttribute('data-glass'), 'off');
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.CSS = prevCSS;
  }
});

test('Settings UI renders 3-way theme segmented control, Liquid Glass card, fallback note, and main summary status', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="menu" class="rc-more-menu rc-hidden"></div></body></html>', {
    url: 'http://localhost/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevCSS = globalThis.CSS;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  let reducedTransparency = false;
  dom.window.matchMedia = (q) => ({
    matches: q.includes('prefers-reduced-transparency') ? reducedTransparency : q.includes('prefers-color-scheme: dark'),
    addEventListener() {},
    removeEventListener() {},
  });
  globalThis.CSS = { supports: () => true };

  try {
    const menuEl = dom.window.document.getElementById('menu');
    const state = {
      moreMenuOpen: true,
      wsStatus: 'connected',
      wsRttMs: 35,
      hostAttached: true,
      source: 'cdp',
      identity: { deviceName: 'Android Mobile', role: 'steer' },
      globalPreset: 3,
      themePref: 'dark',
      palettePref: 'default',
      liquidGlassPref: true,
      layoutPref: 'auto',
      sidebarGroupBy: 'auto',
      newChatTurboDefault: true,
    };
    const stored = {};
    const ctl = createMoreMenuController({
      state,
      getMenuEl: () => menuEl,
      getWsClient: () => null,
      renderMenu: renderMobileMoreMenu,
      formatPresetBadge: () => ({ label: 'TURBO (3)' }),
      layoutButtonLabel: () => '视图: 自动',
      themeButtonLabel: (m) => (m === 'dark' ? '外观: 深色' : m === 'light' ? '外观: 浅色' : '外观: 跟随系统'),
      writeThemePref: (v) => {
        stored.theme = v;
      },
      writePalettePref: (v) => {
        stored.palette = v;
      },
      writeLiquidGlassPref: (v) => {
        stored.glass = v ? 'on' : 'off';
      },
      getLayoutMode: () => 'mobile',
      alertManager: { getAlertLabel: () => '提醒: 开启', isEnabled: () => true },
      setActionNotice: () => {},
      writeLayoutPref: () => {},
      applyLayoutAttrs: () => {},
      renderSidebarList: () => {},
      renderStudioPanels: () => {},
      refreshAllData: () => {},
      handleUnpairDevice: () => {},
    });

    // Root settings page shows "液态玻璃 开" in 显示与界面 subtitle
    ctl.render();
    const appearanceDir = menuEl.querySelector('[data-more-section="appearance"]');
    assert.ok(appearanceDir);
    assert.match(appearanceDir.textContent, /深色.*默认经典.*液态玻璃 开/);

    // Navigate into 显示与界面
    appearanceDir.click();
    const segBtns = Array.from(menuEl.querySelectorAll('.rc-theme-seg-btn'));
    assert.equal(segBtns.length, 3);
    assert.equal(menuEl.querySelector('.rc-theme-seg-btn[data-theme-opt="dark"]')?.getAttribute('aria-checked'), 'true');

    // Switch theme to light via 3-way segmented control
    menuEl.querySelector('.rc-theme-seg-btn[data-theme-opt="light"]').click();
    assert.equal(state.themePref, 'light');
    assert.equal(stored.theme, 'light');
    assert.equal(dom.window.document.documentElement.getAttribute('data-theme'), 'light');

    // Toggle Liquid Glass switch off -> updates storage & data-glass immediately
    const glassSwitch = Array.from(menuEl.querySelectorAll('button[role="switch"]')).find((b) =>
      b.textContent.includes('液态玻璃')
    );
    assert.ok(glassSwitch);
    assert.equal(glassSwitch.getAttribute('aria-checked'), 'true');
    glassSwitch.click();
    assert.equal(state.liquidGlassPref, false);
    assert.equal(stored.glass, 'off');
    assert.equal(dom.window.document.documentElement.getAttribute('data-glass'), 'off');

    // Re-enable under reduced transparency -> shows fallback explanation
    reducedTransparency = true;
    Array.from(menuEl.querySelectorAll('button[role="switch"]'))
      .find((b) => b.textContent.includes('液态玻璃'))
      .click();
    assert.equal(state.liquidGlassPref, true);
    assert.equal(dom.window.document.documentElement.getAttribute('data-glass'), 'off');
    assert.match(menuEl.querySelector('.rc-more-card-note')?.textContent || '', /已按关闭显示/);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.CSS = prevCSS;
  }
});

test('liquid-glass.css enforces performance constraint (no backdrop-filter on scrolling project groups), readable nested popovers, unblocked modal glass, and wrapping inline code without horizontal overflow', () => {
  const css = fs.readFileSync(path.resolve('remote/pwa/src/styles/liquid-glass.css'), 'utf8');
  const timelineCss = fs.readFileSync(path.resolve('remote/pwa/src/styles/timeline.css'), 'utf8');
  const mobileCss = fs.readFileSync(path.resolve('remote/pwa/src/styles/mobile-polish.css'), 'utf8');
  assert.match(css, /\.rc-proj-group\{[^}]*backdrop-filter:none/);
  assert.match(css, /\.rc-md-code[^}]*overflow-wrap:anywhere/);
  assert.doesNotMatch(css, /\.rc-md-code[^}]*white-space:nowrap/);
  assert.match(timelineCss, /\.rc-timeline\s*\{[^}]*overflow-x:\s*hidden;/);
  assert.doesNotMatch(mobileCss, /\.rc-more-menu\s*\{[^}]*backdrop-filter:/);
  assert.match(mobileCss, /\.rc-more-group\s*\{[^}]*flex-shrink:\s*0/);
  assert.match(mobileCss, /\.rc-more-body\s*\{[^}]*min-height:\s*0/);
  assert.match(mobileCss, /\[data-mobile-view=detail\]\s*\.rc-notice-bar\s*\{[^}]*--rc-inset-top/);
  assert.match(css, /\[data-mobile-view="list"\]\s*\.rc-main\{margin-bottom:calc\(76px/);
  assert.match(css, /\[data-glass-level=low\]\{--g-b:8px;--g-s:125%\}/);
  assert.match(css, /\[data-glass-level=high\]\{--g-b:26px;--g-s:170%\}/);
  assert.match(css, /backdrop-filter:blur\(var\(--g-b,16px\)\) saturate\(var\(--g-s,150%\)\)/);
  assert.match(css, /:is\(\.rc-inbox-card \.rc-btn:not\(\.is-primary,\.is-danger\),\.rc-inbox-head \.rc-btn\)/);
  assert.match(css, /:is\(\.rc-more-sheet,\.rc-modal-card\)\{background:linear-gradient\(150deg,var\(--g-m\)\)/);
  assert.match(css, /\.rc-convo-sheet[^}]*backdrop-filter:blur\(/);
  assert.match(css, /\[data-glass="on"\] :is\(\.rc-convo-sheet,\.rc-inbox-modal\)/);
  assert.match(css, /:root\[data-glass="on"\][^}]*var\(--_d,/);
  assert.match(css, /:root\[data-glass="on"\] \[data-layout-mode="mobile"\]\[data-mobile-view="list"\] \.rc-mobile-nav\{position:fixed/);
  assert.match(css, /:is\(\.rc-attach-popover,\.rc-model-popover,\.rc-ctx-popover\)\{background:var\(--g-pop\)/);
  assert.doesNotMatch(css, /\.rc-attach-popover[^}]*backdrop-filter:/);
});

test('renderSidebarListView preserves sidebarList.scrollTop when expanding/collapsing a project group', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="list" class="rc-scroll-list"></div></body></html>', {
    url: 'http://localhost/',
  });
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const listEl = dom.window.document.getElementById('list');
    // Simulate Chromium/WebView clamping scrollTop to 0 when children are replaced
    const origReplace = listEl.replaceChildren.bind(listEl);
    listEl.replaceChildren = (...nodes) => {
      listEl.scrollTop = 0;
      return origReplace(...nodes);
    };

    const state = {
      mobileTab: 'chats',
      filter: 'all',
      searchQuery: '',
      sidebarGroupBy: 'project',
      selectedProjectId: '',
      collapsedProjects: new Set(['p-beta']),
      expandedProjectGroups: new Set(),
      projects: [
        { id: 'p-alpha', name: 'alpha' },
        { id: 'p-beta', name: 'beta' },
      ],
      conversations: [
        { id: '11111111-1111-4111-8111-111111111111', title: 'Alpha Chat', status: 'IDLE', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:00:00Z', waitingSteps: [] },
        { id: '22222222-2222-4222-8222-222222222222', title: 'Beta Chat', status: 'IDLE', projectId: 'p-beta', lastModifiedTime: '2026-12-07T05:00:00Z', waitingSteps: [] },
      ],
    };

    const render = () =>
      renderSidebarListView({
        state,
        refs: { sidebarList: listEl },
        resolvedLayoutMode: 'mobile',
        onSelectConversation: () => {},
        onToggleCollapseProject: (key) => {
          if (state.collapsedProjects.has(key)) state.collapsedProjects.delete(key);
          else state.collapsedProjects.add(key);
          render();
        },
      });

    render();
    assert.equal(listEl.querySelectorAll('.rc-convo-item').length, 1);

    // User scrolls down and clicks collapsed "beta" project header to expand
    listEl.scrollTop = 480;
    const heads = listEl.querySelectorAll('.rc-proj-group-head');
    heads[1].click();

    assert.equal(listEl.querySelectorAll('.rc-convo-item').length, 2, 'beta project should now be expanded');
    assert.equal(listEl.scrollTop, 480, 'scrollTop must stay preserved after expanding project group');
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
  }
});

test('mobile project filter uses custom Liquid Glass picker sheet instead of native white <select>', () => {
  const dom = new JSDOM(
    '<!doctype html><html data-glass="on" data-theme="dark"><body><div id="f"></div><div id="g"></div><div id="p"></div></body></html>',
    { url: 'http://localhost/' }
  );
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const refs = {
      filterRow: dom.window.document.getElementById('f'),
      groupRow: dom.window.document.getElementById('g'),
      projFilterRow: dom.window.document.getElementById('p'),
      navApprovalsBadge: dom.window.document.createElement('span'),
    };
    const state = {
      filter: 'all',
      sidebarGroupBy: 'auto',
      includeSubagents: false,
      selectedProjectId: '',
      conversations: [
        { id: '11111111-1111-4111-8111-111111111111', title: 'A', status: 'IDLE', projectId: 'p-1', waitingSteps: [] },
        { id: '22222222-2222-4222-8222-222222222222', title: 'B', status: 'IDLE', projectId: 'p-2', waitingSteps: [] },
      ],
      studioOverview: {
        projects: [
          { id: 'p-1', name: 'gemini-test' },
          { id: 'p-2', name: 'shenmo-port' },
        ],
        worktreeByCid: {},
      },
    };
    let picked = null;
    renderFilterChipsView({
      state,
      refs,
      resolvedLayoutMode: 'mobile',
      onSelectProject: (val) => {
        picked = val;
      },
    });
    assert.equal(refs.projFilterRow.querySelector('select'), null, 'mobile must not render native <select>');
    const trigger = refs.projFilterRow.querySelector('button.rc-sidebar-proj-select');
    assert.ok(trigger);
    assert.match(trigger.textContent, /项目：全部项目/);

    trigger.click();
    const overlay = dom.window.document.body.querySelector('[data-proj-picker="true"].rc-more-menu');
    assert.ok(overlay, 'clicking trigger should open glass .rc-more-menu picker');
    assert.ok(overlay.querySelector('.rc-more-sheet'), 'picker should reuse .rc-more-sheet Liquid Glass surface');
    const opts = overlay.querySelectorAll('.rc-more-item[role="option"]');
    assert.equal(opts.length, 3);
    assert.equal(opts[0].getAttribute('aria-selected'), 'true');

    opts[1].click();
    assert.equal(picked, 'p-1');
    assert.equal(dom.window.document.body.querySelector('[data-proj-picker="true"]'), null, 'selecting closes picker');
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
  }
});

test('sidebar conversation dot shows spinning ring for active chat, calm hollow ring for background-only, green unread dot, and gray read dot', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="list" class="rc-scroll-list"></div></body></html>', {
    url: 'http://localhost/',
  });
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const listEl = dom.window.document.getElementById('list');
    const state = {
      mobileTab: 'chats',
      filter: 'all',
      searchQuery: '',
      sidebarGroupBy: 'recent',
      selectedProjectId: '',
      conversations: [
        { id: '11111111-1111-4111-8111-111111111111', title: 'Running Chat', status: 'RUNNING', lastModifiedTime: '2026-12-07T06:05:00Z', waitingSteps: [] },
        { id: '22222222-2222-4222-8222-222222222222', title: 'Bg Task Read', status: 'IDLE', backgroundRunning: true, lastModifiedTime: '2026-12-07T06:04:00Z', waitingSteps: [] },
        { id: '55555555-5555-4555-8555-555555555555', title: 'Bg Task Unread', status: 'IDLE', backgroundRunning: true, lastModifiedTime: '2026-12-07T06:03:00Z', waitingSteps: [] },
        { id: '33333333-3333-4333-8333-333333333333', title: 'Unread Idle Chat', status: 'IDLE', lastModifiedTime: '2026-12-07T06:02:00Z', waitingSteps: [] },
        { id: '44444444-4444-4444-8444-444444444444', title: 'Read Idle Chat', status: 'IDLE', lastModifiedTime: '2026-12-07T06:01:00Z', waitingSteps: [] },
      ],
    };
    renderSidebarListView({
      state,
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      unreadIds: new Set(['33333333-3333-4333-8333-333333333333', '55555555-5555-4555-8555-555555555555']),
      onSelectConversation: () => {},
    });
    const dots = Array.from(listEl.querySelectorAll('.rc-convo-dot'));
    assert.equal(dots.length, 5);
    // 1. Foreground running -> spinning ring
    assert.equal(dots[0].getAttribute('data-tone'), 'info');
    assert.equal(dots[0].getAttribute('data-running'), 'true');
    assert.equal(dots[0].getAttribute('data-bg'), 'false');
    // 2. Background-only (read) -> calm hollow breathing ring (NOT spinning)
    assert.equal(dots[1].getAttribute('data-tone'), 'info');
    assert.equal(dots[1].getAttribute('data-running'), 'false');
    assert.equal(dots[1].getAttribute('data-bg'), 'true');
    // 3. Background-only + unread -> red unread core inside blue ring (NOT spinning)
    assert.equal(dots[2].getAttribute('data-tone'), 'unread');
    assert.equal(dots[2].getAttribute('data-running'), 'false');
    assert.equal(dots[2].getAttribute('data-bg'), 'true');
    assert.equal(dots[2].getAttribute('data-unread'), 'true');
    // 4. Idle + unread -> red notification dot (unread)
    assert.equal(dots[3].getAttribute('data-tone'), 'unread');
    assert.equal(dots[3].getAttribute('data-running'), 'false');
    assert.equal(dots[3].getAttribute('data-bg'), 'false');
    assert.equal(dots[3].getAttribute('data-unread'), 'true');
    // 5. Idle + read -> gray (neutral)
    assert.equal(dots[4].getAttribute('data-tone'), 'neutral');
    assert.equal(dots[4].getAttribute('data-running'), 'false');
    assert.equal(dots[4].getAttribute('data-bg'), 'false');
    assert.equal(dots[4].getAttribute('data-unread'), 'false');
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
  }
});

test('project and pinned headers display running (N 进行) and unread badges without crowding with session count', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="filter"></div><div id="group"></div><div id="proj"></div><span id="badge"></span><div id="list" class="rc-scroll-list"></div></body></html>', {
    url: 'http://localhost/',
  });
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const listEl = dom.window.document.getElementById('list');
    const state = {
      mobileTab: 'chats',
      filter: 'all',
      searchQuery: '',
      sidebarGroupBy: 'project',
      selectedProjectId: '',
      collapsedProjects: new Set(['p-alpha', 'p-beta']),
      expandedProjectGroups: new Set(),
      studioOverview: {
        projects: [
          { id: 'p-alpha', name: 'gemini-test' },
          { id: 'p-beta', name: 'shenmo-port' },
        ],
        worktreeByCid: {},
      },
      projects: [
        { id: 'p-alpha', name: 'gemini-test' },
        { id: 'p-beta', name: 'shenmo-port' },
      ],
      conversations: [
        { id: '11111111-1111-4111-8111-111111111111', title: 'Pinned Unread', status: 'IDLE', pinned: true, projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:06:00Z', waitingSteps: [] },
        { id: '11111111-1111-4111-8111-111111111112', title: 'Pinned Running', status: 'RUNNING', pinned: true, projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:05:30Z', waitingSteps: [] },
        { id: '22222222-2222-4222-8222-222222222222', title: 'A1 Running', status: 'RUNNING', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:05:00Z', waitingSteps: [] },
        { id: '22222222-2222-4222-8222-222222222223', title: 'A2 Running 2', status: 'RUNNING', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:04:30Z', waitingSteps: [] },
        { id: '33333333-3333-4333-8333-333333333333', title: 'A3 Unread', status: 'IDLE', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:04:00Z', waitingSteps: [] },
        { id: '33333333-3333-4333-8333-333333333334', title: 'A4 Waiting Approval', status: 'WAITING', projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:03:30Z', waitingSteps: [{ stepIndex: 5 }] },
        { id: '33333333-3333-4333-8333-333333333335', title: 'A5 Bg Only Read', status: 'IDLE', backgroundRunning: true, projectId: 'p-alpha', lastModifiedTime: '2026-12-07T06:03:00Z', waitingSteps: [] },
        { id: '44444444-4444-4444-8444-444444444444', title: 'B1 Idle Read', status: 'IDLE', projectId: 'p-beta', lastModifiedTime: '2026-12-07T06:02:00Z', waitingSteps: [] },
      ],
    };
    const unreadSet = new Set(['11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333']);
    renderSidebarListView({
      state,
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      unreadIds: unreadSet,
      onSelectConversation: () => {},
    });

    const pinnedHead = listEl.querySelector('.rc-pinned-head');
    assert.equal(pinnedHead.querySelector('.rc-proj-group-count'), null, 'pinned header should not show numeric session count');
    assert.equal(pinnedHead.querySelector('.rc-proj-unread-badge'), null, 'expanded pinned header delegates unread badge to pinned row');
    const pinnedRows = Array.from(listEl.querySelectorAll('.rc-pinned-items .rc-convo-item'));
    assert.equal(pinnedRows[0]?.querySelector('.rc-proj-unread-badge')?.textContent, '未读');
    assert.equal(pinnedRows[1]?.querySelector('.rc-proj-unread-badge'), null);
    assert.ok(pinnedRows[0]?.querySelector('.rc-pinned-lead .rc-pinned-ico'), 'pinned row renders left pin icon tile');
    assert.ok(pinnedRows[0]?.querySelector('.rc-pinned-lead .rc-convo-dot'), 'pinned row docks status dot on icon tile');
    assert.equal(pinnedRows[0]?.querySelector('.rc-convo-top .rc-proj-unread-badge'), null, 'pinned badges stay off top title row');
    assert.ok(pinnedRows[0]?.querySelector('.rc-convo-meta .rc-pinned-badges .rc-proj-unread-badge'), 'pinned badges align on meta row');

    // Collapsed pinned header shows 未读 (without number) and running badge when collapsed
    state.pinnedCollapsed = true;
    renderSidebarListView({
      state,
      refs: { sidebarList: listEl },
      resolvedLayoutMode: 'mobile',
      unreadIds: unreadSet,
      onSelectConversation: () => {},
    });
    assert.equal(listEl.querySelector('.rc-pinned-head .rc-proj-running-badge')?.textContent, '1 进行');
    assert.equal(listEl.querySelector('.rc-pinned-head .rc-proj-unread-badge')?.textContent, '未读');
    assert.equal(listEl.querySelector('.rc-pinned-head .rc-proj-group-count'), null);
    state.pinnedCollapsed = false;

    const groups = Array.from(listEl.querySelectorAll('.rc-proj-group'));
    assert.equal(groups.length, 2);
    // gemini-test: 2 foreground running (bg-only and waiting-approval excluded), 2 unread (1 unread + 1 waiting), 5 sessions stacked below title
    assert.equal(groups[0].getAttribute('data-has-running'), 'true');
    assert.equal(groups[0].getAttribute('data-has-unread'), 'true');
    assert.equal(groups[0].querySelector('.rc-proj-running-badge')?.textContent, '2 进行');
    assert.ok(groups[0].querySelector('.rc-proj-running-badge .rc-proj-run-dot'));
    assert.equal(groups[0].querySelector('.rc-proj-unread-badge')?.textContent, '2 未读');
    assert.equal(groups[0].querySelector('.rc-proj-group-main .rc-proj-group-count')?.textContent, '5 个会话');
    // shenmo-port: 0 running, 0 unread -> 1 session stacked below title
    assert.equal(groups[1].getAttribute('data-has-running'), 'false');
    assert.equal(groups[1].getAttribute('data-has-unread'), 'false');
    assert.equal(groups[1].querySelector('.rc-proj-running-badge'), null);
    assert.equal(groups[1].querySelector('.rc-proj-unread-badge'), null);
    assert.equal(groups[1].querySelector('.rc-proj-group-main .rc-proj-group-count')?.textContent, '1 个会话');

    // Mobile project picker sheet in recent mode should also display N 进行 + N 未读
    state.sidebarGroupBy = 'recent';
    const filterRefs = {
      filterRow: dom.window.document.getElementById('filter'),
      groupRow: dom.window.document.getElementById('group'),
      projFilterRow: dom.window.document.getElementById('proj'),
      navApprovalsBadge: dom.window.document.getElementById('badge'),
    };
    renderFilterChipsView({
      state,
      refs: filterRefs,
      resolvedLayoutMode: 'mobile',
      unreadIds: unreadSet,
      onSelectProject: () => {},
    });
    filterRefs.projFilterRow.querySelector('button.rc-sidebar-proj-select').click();
    const pickerOpts = Array.from(dom.window.document.body.querySelectorAll('[data-proj-picker="true"] .rc-more-item[role="option"]'));
    // Option 1 is gemini-test (includes pinned + regular: 3 running, 3 unread)
    assert.equal(pickerOpts[1].querySelector('.rc-proj-running-badge')?.textContent, '3 进行');
    assert.equal(pickerOpts[1].querySelector('.rc-proj-unread-badge')?.textContent, '3 未读');
    // Option 2 is shenmo-port (0 running, 0 unread)
    assert.equal(pickerOpts[2].querySelector('.rc-proj-running-badge'), null);
    assert.equal(pickerOpts[2].querySelector('.rc-proj-unread-badge'), null);
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
  }
});

test('adaptive wallpaper manager persists preferences, sanitizes custom data URLs, renders 10 built-in wallpapers in Settings, and serves static JPGs', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="menu" class="rc-more-menu rc-hidden"></div></body></html>', {
    url: 'http://localhost/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevCSS = globalThis.CSS;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = { supports: () => true };
  dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });

  try {
    assert.equal(BUILTIN_WALLPAPERS.length, 10);
    assert.equal(sanitizeCustomWallpaperUrl('javascript:alert(1)'), '');
    assert.equal(sanitizeCustomWallpaperUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
    const safeImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    assert.equal(sanitizeCustomWallpaperUrl(safeImg), safeImg);

    const init = readInitialWallpaperPrefs();
    assert.equal(init.wallpaperId, 'none');
    assert.equal(init.wallpaperTone, 'balanced');

    const offRes = applyWallpaperPrefs({ id: 'none', tone: 'balanced' });
    assert.equal(offRes.active, false);
    assert.equal(dom.window.document.documentElement.getAttribute('data-wallpaper'), 'off');
    assert.equal(dom.window.document.getElementById('rc-wp-layer'), null);

    const onRes = applyWallpaperPrefs({ id: 'wp-03', tone: 'soft' });
    assert.equal(onRes.active, true);
    assert.equal(dom.window.document.documentElement.getAttribute('data-wallpaper'), 'on');
    assert.equal(dom.window.document.documentElement.getAttribute('data-wp-tone'), 'soft');
    assert.equal(dom.window.document.querySelector('#rc-wp-layer .rc-wp-img')?.getAttribute('src'), '/wallpapers/wp-03.jpg');

    assert.equal(writeWallpaperPrefs({ id: 'wp-03', tone: 'soft' }), true);
    const reloaded = readInitialWallpaperPrefs();
    assert.equal(reloaded.wallpaperId, 'wp-03');
    assert.equal(reloaded.wallpaperTone, 'soft');

    // Settings UI: 显示与界面 -> 背景壁纸
    const menuEl = dom.window.document.getElementById('menu');
    const state = {
      moreMenuOpen: true,
      wsStatus: 'connected',
      hostAttached: true,
      identity: { deviceName: 'Android', role: 'steer' },
      globalPreset: 3,
      themePref: 'dark',
      palettePref: 'default',
      liquidGlassPref: true,
      wallpaperId: 'none',
      wallpaperTone: 'balanced',
      wallpaperCustomUrl: '',
      layoutPref: 'auto',
      sidebarGroupBy: 'auto',
    };
    const ctl = createMoreMenuController({
      state,
      getMenuEl: () => menuEl,
      renderMenu: renderMobileMoreMenu,
      formatPresetBadge: () => ({ label: 'TURBO' }),
      layoutButtonLabel: () => '视图: 自动',
      themeButtonLabel: () => '外观: 深色',
      writeThemePref: () => {},
      writePalettePref: () => {},
      writeLiquidGlassPref: () => {},
      onSelectWallpaper: (id) => {
        state.wallpaperId = applyWallpaperPrefs({ id, tone: state.wallpaperTone, customUrl: state.wallpaperCustomUrl }).id;
      },
      onSelectWallpaperTone: (tone) => {
        const res = applyWallpaperPrefs({ id: state.wallpaperId, tone, customUrl: state.wallpaperCustomUrl });
        state.wallpaperTone = res.tone;
        state.wallpaperOpacity = res.opacity;
      },
      onSelectWallpaperOpacity: (opacity) => {
        const res = applyWallpaperPrefs({ id: state.wallpaperId, opacity, customUrl: state.wallpaperCustomUrl });
        state.wallpaperTone = res.tone;
        state.wallpaperOpacity = res.opacity;
      },
      onPickCustomWallpaper: () => {},
      onSelectProjectGap: (gap) => {
        state.projectGapPx = applyProjectGapPref(gap);
      },
      getLayoutMode: () => 'mobile',
      alertManager: { getAlertLabel: () => '提醒: 开启', isEnabled: () => true },
      setActionNotice: () => {},
      writeLayoutPref: () => {},
      applyLayoutAttrs: () => {},
      renderSidebarList: () => {},
      renderStudioPanels: () => {},
      refreshAllData: () => {},
      handleUnpairDevice: () => {},
    });

    ctl.render();
    menuEl.querySelector('[data-more-section="appearance"]').click();
    const wpDir = menuEl.querySelector('[data-more-section="wallpaper"]');
    assert.ok(wpDir, 'expected 背景壁纸 entry under 显示与界面');
    wpDir.click();

    const tiles = menuEl.querySelectorAll('.rc-wp-tile');
    assert.equal(tiles.length, 12, 'expected default + upload + 10 built-in anime wallpapers');
    menuEl.querySelector('.rc-wp-tile[data-wp-id="wp-01"]').click();
    assert.equal(state.wallpaperId, 'wp-01');
    assert.equal(dom.window.document.querySelector('#rc-wp-layer .rc-wp-img')?.getAttribute('src'), '/wallpapers/wp-01.jpg');

    menuEl.querySelector('.rc-theme-seg-btn[data-wp-tone-opt="vivid"]').click();
    assert.equal(state.wallpaperTone, 'vivid');
    assert.equal(state.wallpaperOpacity, 56);
    assert.equal(dom.window.document.documentElement.getAttribute('data-wp-tone'), 'vivid');
    assert.equal(dom.window.document.documentElement.style.getPropertyValue('--wp-op'), '0.56');

    // Dragging slider to custom non-preset value deselects all 3 preset buttons above
    const wpSlider = menuEl.querySelector('input.rc-range[aria-label="背景遮罩浓度"]');
    assert.ok(wpSlider);
    assert.equal(wpSlider.value, '56');
    wpSlider.value = '68';
    wpSlider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(state.wallpaperOpacity, 68);
    assert.equal(state.wallpaperTone, 'custom');
    assert.equal(dom.window.document.documentElement.style.getPropertyValue('--wp-op'), '0.68');
    const checkedPresets = Array.from(menuEl.querySelectorAll('.rc-theme-seg-btn[data-wp-tone-opt]')).filter(
      (b) => b.getAttribute('aria-checked') === 'true'
    );
    assert.equal(checkedPresets.length, 0, 'custom slider point must deselect all 3 preset stops');

    // Project gap slider in 显示与界面 updates --rc-proj-gap and persists
    assert.equal(readInitialProjectGap(), 6);
    assert.equal(writeProjectGap(3), 3);
    assert.equal(readInitialProjectGap(), 3);
    menuEl.querySelector('.rc-more-back-btn').click();
    const gapSlider = menuEl.querySelector('input.rc-range[aria-label="项目卡片间距"]');
    assert.ok(gapSlider, 'expected project gap slider in 显示与界面');
    gapSlider.value = '2';
    gapSlider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(state.projectGapPx, 2);
    assert.equal(dom.window.document.documentElement.style.getPropertyValue('--rc-proj-gap'), '2px');

    // Static gateway resolution for built wallpaper asset
    const resolved = resolveStaticFile('/wallpapers/wp-01.jpg', path.resolve('remote/pwa/dist'));
    assert.equal(resolved.ok, true);
    assert.equal(resolved.contentType, 'image/jpeg');
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.CSS = prevCSS;
  }
});

test('renderFilterChipsView preserves bottom-nav inbox badge from state.inboxData instead of clobbering it to 0', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="f"></div><div id="g"></div><div id="p"></div><span id="b" class="rc-nav-badge rc-hidden">0</span></body></html>', {
    url: 'http://localhost/',
  });
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const badge = dom.window.document.getElementById('b');
    renderFilterChipsView({
      state: {
        filter: 'all',
        sidebarGroupBy: 'project',
        includeSubagents: false,
        selectedProjectId: '',
        conversations: [
          { id: '11111111-1111-4111-8111-111111111111', title: 'Chat', status: 'IDLE', waitingSteps: [] },
        ],
        inboxData: { ok: true, counts: { total: 1 } },
      },
      refs: {
        filterRow: dom.window.document.getElementById('f'),
        groupRow: dom.window.document.getElementById('g'),
        projFilterRow: dom.window.document.getElementById('p'),
        navApprovalsBadge: badge,
      },
      resolvedLayoutMode: 'mobile',
    });
    assert.equal(badge.textContent, '1');
    assert.equal(badge.classList.contains('rc-hidden'), false);
  } finally {
    dom.window.close();
    globalThis.document = prevDoc;
  }
});

test('Remote inbox supports persistent dismiss & restore for non-blocking items, protects blocking items, updates badge, and resurfaces on new commits', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'http://localhost/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  try {
    const host = dom.window.document.getElementById('host');
    const landableItem = {
      schema: 1,
      id: 'landable:030df61a4257673e',
      kind: 'landable',
      priority: 50,
      cid: '',
      parentCid: '',
      title: 'port/T-0145 → port/main',
      project: 'shenmo-port',
      branch: 'port/T-0145',
      summary: '5 ahead · 15 files (+1507/-316) · no_tests',
      receiptSummary: { headShortSha: 'db42f49', ahead: 5, dirtyCount: 0, added: 1507, deleted: 316, verificationState: 'no_tests' },
      updatedAt: 1795727721000,
      actions: [{ id: 'receipt', label: 'Receipt' }],
      meta: { projectId: 'proj-1' },
    };
    const blockingItem = {
      schema: 1,
      id: 'approval:chat-1:abcd',
      kind: 'approval',
      priority: 90,
      cid: '11111111-1111-4111-8111-111111111111',
      parentCid: '',
      title: 'Pending Command',
      summary: 'npm test',
      updatedAt: 1796638000000,
      actions: [{ id: 'jump', label: 'Open' }],
      meta: {},
    };
    const inboxData = {
      ok: true,
      counts: { total: 2, blocking: 1, landable: 1, swarm_alert: 0, review: 0 },
      items: [blockingItem, landableItem],
    };

    // Blocking item cannot be dismissed
    assert.equal(dismissRemoteInboxItem(blockingItem), false);
    assert.equal(computeRemoteInboxBadgeCount(inboxData, 0), 2);

    let activeFilter = 'all';
    let renderAgain = null;
    renderAgain = (data = inboxData, nextFilter = activeFilter) => {
      activeFilter = nextFilter;
      renderDecisionInboxView({
        containerEl: host,
        inboxData: data,
        activeFilter,
        isOverlay: false,
        onSelectFilter: (f) => renderAgain(data, f),
        onDismissItem: (it) => {
          dismissRemoteInboxItem(it);
          renderAgain(data, activeFilter);
        },
        onRestoreDismissed: (it) => {
          restoreRemoteInboxDismissals(it?.id || '');
          renderAgain(data, activeFilter);
        },
      });
    };
    renderAgain();

    // Only non-blocking landable card renders a dismiss button
    const cards = Array.from(host.querySelectorAll('.rc-inbox-card'));
    assert.equal(cards.length, 2);
    assert.equal(cards[0].querySelector('[data-rc-inbox-action="dismiss"]'), null, 'blocking card must not expose dismiss');
    const dismissBtn = cards[1].querySelector('[data-rc-inbox-action="dismiss"]');
    assert.ok(dismissBtn, 'unbound landable card must expose dismiss button');

    // Click dismiss -> card disappears from all, badge drops from 2 to 1, hidden tab shows (1) without middle banner
    dismissBtn.click();
    assert.equal(host.querySelectorAll('.rc-inbox-card').length, 1);
    assert.equal(computeRemoteInboxBadgeCount(inboxData, 0), 1);
    assert.equal(host.querySelector('.rc-inbox-dismissed-bar'), null, 'all tab should not render middle dismissed bar');
    const hiddenTab = host.querySelector('[data-rc-inbox-filter="dismissed"]');
    assert.ok(hiddenTab, 'filter bar must expose dismissed tab');
    assert.match(hiddenTab.textContent, /已隐藏 \(1\)/);

    // When landable is the only item, all tab shows clean empty state (0) and never lists hidden items
    const landableOnly = { ok: true, counts: { total: 1, landable: 1 }, items: [landableItem] };
    assert.equal(computeRemoteInboxBadgeCount(landableOnly, 0), 0);
    renderAgain(landableOnly, 'all');
    assert.equal(host.querySelectorAll('.rc-inbox-card').length, 0);
    assert.equal(host.querySelector('.rc-inbox-dismissed-bar'), null);
    assert.match(host.querySelector('[data-rc-inbox-filter="all"]').textContent, /全部 \(0\)/);
    assert.match(host.querySelector('[data-rc-inbox-filter="dismissed"]').textContent, /已隐藏 \(1\)/);
    renderAgain(inboxData, 'all');

    // If branch gets a new commit (fingerprint changes), item automatically resurfaces
    const updatedLandable = {
      ...landableItem,
      receiptSummary: { ...landableItem.receiptSummary, headShortSha: '9999aaa', ahead: 6 },
      updatedAt: 1796639999000,
    };
    assert.equal(computeRemoteInboxBadgeCount({ ok: true, counts: { total: 1 }, items: [updatedLandable] }, 0), 1);

    // Switching to 已隐藏 tab shows hidden card with restore button; clicking restore returns it to 全部
    host.querySelector('[data-rc-inbox-filter="dismissed"]').click();
    const hiddenCards = Array.from(host.querySelectorAll('.rc-inbox-card'));
    assert.equal(hiddenCards.length, 1);
    assert.equal(hiddenCards[0].getAttribute('data-inbox-dismissed'), 'true');
    assert.equal(hiddenCards[0].querySelector('[data-rc-inbox-action="dismiss"]'), null);
    const restoreBtn = hiddenCards[0].querySelector('[data-rc-inbox-action="restore"]');
    assert.ok(restoreBtn, 'dismissed tab card must expose restore button');
    restoreBtn.click();
    assert.equal(host.querySelectorAll('.rc-inbox-card').length, 0);
    assert.match(host.querySelector('[data-rc-inbox-filter="dismissed"]').textContent, /已隐藏 \(0\)/);
    assert.match(host.querySelector('[data-rc-inbox-filter="all"]').textContent, /全部 \(2\)/);
    assert.equal(computeRemoteInboxBadgeCount(inboxData, 0), 2);
    host.querySelector('[data-rc-inbox-filter="all"]').click();
    assert.equal(host.querySelectorAll('.rc-inbox-card').length, 2);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
  }
});

test('visual theme packs, appearance tuning sliders (blur/radius/surfaceAlpha), and light-mode wallpaper glass CSS', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="menu" class="rc-more-menu rc-hidden"></div></body></html>', {
    url: 'http://localhost/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevCSS = globalThis.CSS;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = { supports: () => true };
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  try {
    // 1. Curated visual theme packs (classic + 3 light + 3 dark)
    assert.equal(VISUAL_THEME_PACKS.length, 7);
    const azure = getVisualThemePack('azure-breeze');
    assert.ok(azure, 'azure-breeze light theme pack must exist');
    assert.equal(azure.theme, 'light');
    assert.equal(azure.palette, 'slate-cobalt');
    assert.equal(azure.wallpaper, 'wp-04');
    assert.ok(azure.blur >= 3, 'light theme pack should include soft background blur');
    assert.equal(
      matchVisualThemePack({ themePref: 'light', palettePref: 'slate-cobalt', wallpaperId: 'wp-04' }),
      'azure-breeze'
    );
    assert.equal(
      matchVisualThemePack({ themePref: 'dark', palettePref: 'slate-cobalt', wallpaperId: 'wp-04' }),
      ''
    );

    // 2. CSSOM variables & localStorage persistence for blur, card radius, and glass surface alpha (down to 12%)
    const defaults = readInitialAppearanceTuning();
    assert.deepEqual(defaults, { projectGapPx: 6, wallpaperBlurPx: 0, cardRadiusPx: 18, surfaceAlpha: 64 });

    const applied = applyAppearanceTuning({ wallpaperBlurPx: 6, cardRadiusPx: 22, surfaceAlpha: 18, projectGapPx: 10 });
    assert.deepEqual(applied, { wallpaperBlurPx: 6, cardRadiusPx: 22, surfaceAlpha: 18, projectGapPx: 10 });
    const rootStyle = dom.window.document.documentElement.style;
    assert.equal(rootStyle.getPropertyValue('--wp-blur'), '6px');
    assert.equal(rootStyle.getPropertyValue('--wp-scale'), '1.07');
    assert.equal(rootStyle.getPropertyValue('--rc-card-r'), '22px');
    assert.equal(rootStyle.getPropertyValue('--rc-glass-a'), '0.18');
    assert.equal(rootStyle.getPropertyValue('--rc-proj-gap'), '10px');

    assert.equal(applyAppearanceTuning({ surfaceAlpha: 5 }).surfaceAlpha, 12, 'surfaceAlpha clamps at 12% floor');
    assert.equal(rootStyle.getPropertyValue('--rc-glass-a'), '0.12');

    applyAppearanceTuning({ wallpaperBlurPx: 0 });
    assert.equal(rootStyle.getPropertyValue('--wp-blur'), '0px');
    assert.equal(rootStyle.getPropertyValue('--wp-scale'), '1');

    writeAppearanceTuning({ wallpaperBlurPx: 5, cardRadiusPx: 24, surfaceAlpha: 28, projectGapPx: 12 });
    assert.deepEqual(readInitialAppearanceTuning(), {
      projectGapPx: 12,
      wallpaperBlurPx: 5,
      cardRadiusPx: 24,
      surfaceAlpha: 28,
    });

    // 3. Settings UI renders Theme Pack strip, Radius/Alpha/Gap sliders, and Wallpaper Blur slider
    const menuEl = dom.window.document.getElementById('menu');
    const state = {
      moreMenuOpen: true,
      wsStatus: 'connected',
      hostAttached: true,
      identity: { deviceName: 'Android', role: 'steer' },
      globalPreset: 3,
      themePref: 'light',
      palettePref: 'default',
      liquidGlassPref: true,
      wallpaperId: 'none',
      wallpaperTone: 'balanced',
      wallpaperOpacity: 82,
      wallpaperBlurPx: 0,
      cardRadiusPx: 18,
      surfaceAlpha: 76,
      wallpaperCustomUrl: '',
      projectGapPx: 6,
      layoutPref: 'auto',
      sidebarGroupBy: 'auto',
    };
    const appliedPacks = [];
    const ctl = createMoreMenuController({
      state,
      getMenuEl: () => menuEl,
      renderMenu: renderMobileMoreMenu,
      formatPresetBadge: () => ({ label: 'TURBO' }),
      layoutButtonLabel: () => '视图: 自动',
      themeButtonLabel: () => '外观: 浅色',
      writeThemePref: () => {},
      writePalettePref: () => {},
      writeLiquidGlassPref: () => {},
      onApplyThemePack: (packId) => {
        appliedPacks.push(packId);
        const pack = getVisualThemePack(packId);
        if (!pack) return;
        state.themePref = pack.theme;
        state.palettePref = pack.palette;
        state.wallpaperId = pack.wallpaper;
        state.wallpaperOpacity = pack.opacity;
        state.wallpaperBlurPx = pack.blur;
        state.cardRadiusPx = pack.radius;
        state.surfaceAlpha = pack.surfaceAlpha;
        applyAppearanceTuning({ wallpaperBlurPx: pack.blur, cardRadiusPx: pack.radius, surfaceAlpha: pack.surfaceAlpha });
      },
      onSelectWallpaper: (id) => {
        state.wallpaperId = id;
      },
      onSelectWallpaperTone: () => {},
      onSelectWallpaperOpacity: (op) => {
        state.wallpaperOpacity = op;
      },
      onSelectWallpaperBlur: (b) => {
        state.wallpaperBlurPx = applyAppearanceTuning({ wallpaperBlurPx: b }).wallpaperBlurPx;
      },
      onSelectCardRadius: (r) => {
        state.cardRadiusPx = applyAppearanceTuning({ cardRadiusPx: r }).cardRadiusPx;
      },
      onSelectSurfaceAlpha: (a) => {
        state.surfaceAlpha = applyAppearanceTuning({ surfaceAlpha: a }).surfaceAlpha;
      },
      onSelectProjectGap: (g) => {
        state.projectGapPx = applyAppearanceTuning({ projectGapPx: g }).projectGapPx;
      },
      onPickCustomWallpaper: () => {},
      getLayoutMode: () => 'mobile',
      alertManager: { getAlertLabel: () => '提醒: 开启', isEnabled: () => true },
      setActionNotice: () => {},
      writeLayoutPref: () => {},
      applyLayoutAttrs: () => {},
      renderSidebarList: () => {},
      renderStudioPanels: () => {},
      refreshAllData: () => {},
      handleUnpairDevice: () => {},
    });
    ctl.render();

    // Open 显示与界面 subpage
    menuEl.querySelector('[data-more-section="appearance"]').click();
    const packCards = Array.from(menuEl.querySelectorAll('.rc-tp-card'));
    assert.equal(packCards.length, 7, 'appearance subpage must show all 7 visual theme packs');

    // Simulate user scrolling body vertically and theme-pack strip horizontally before clicking a Theme Pack
    menuEl.querySelector('.rc-more-body').scrollTop = 140;
    menuEl.querySelector('.rc-tp-strip').scrollLeft = 220;
    const azureCard = menuEl.querySelector('.rc-tp-card[data-theme-pack="azure-breeze"]');
    assert.ok(azureCard);
    azureCard.click();
    assert.deepEqual(appliedPacks, ['azure-breeze']);
    assert.equal(state.moreMenuOpen, true, 'clicking theme pack must keep settings open');
    assert.equal(menuEl.querySelector('.rc-more-subtitle')?.textContent, '显示与界面', 'must stay on appearance subpage');
    assert.equal(menuEl.querySelector('.rc-more-body')?.scrollTop, 140, 'theme pack click must preserve vertical scrollTop');
    assert.equal(menuEl.querySelector('.rc-tp-strip')?.scrollLeft, 220, 'theme pack click must preserve horizontal strip scrollLeft');
    assert.equal(menuEl.querySelector('.rc-tp-card[data-theme-pack="azure-breeze"]')?.getAttribute('aria-pressed'), 'true');
    assert.equal(rootStyle.getPropertyValue('--wp-blur'), '4px');
    assert.equal(rootStyle.getPropertyValue('--rc-card-r'), '20px');
    assert.equal(rootStyle.getPropertyValue('--rc-glass-a'), '0.54');

    // Live interactive preview box renders inside 显示与界面 with active wallpaper & 2 sample project cards
    const pvBox = menuEl.querySelector('.rc-tune-pv');
    assert.ok(pvBox, 'live preview box must render above tuning sliders');
    assert.equal(pvBox.querySelectorAll('.rc-tune-pv-card').length, 2, 'live preview box shows 2 sample project cards');
    assert.equal(pvBox.querySelector('.rc-wp-img')?.getAttribute('src'), '/wallpapers/wp-04.jpg');

    // Verify 卡片圆角, 卡片通透度 (min 12%), 主页项目间距 sliders exist on 显示与界面 and DO NOT tear down DOM or close menu on drag/commit/WS ticks
    const radiusSlider = menuEl.querySelector('input[type="range"][aria-label="卡片圆角"]');
    const alphaSlider = menuEl.querySelector('input[type="range"][aria-label="卡片通透度"]');
    const gapSlider = menuEl.querySelector('input[type="range"][aria-label="项目卡片间距"]');
    assert.ok(radiusSlider, 'card radius slider must render');
    assert.ok(alphaSlider, 'card surface opacity slider must render');
    assert.equal(alphaSlider.min, '12', 'card surface opacity slider allows ultra-clear 12% minimum');
    assert.ok(gapSlider, 'project gap slider must render');
    alphaSlider.value = '16';
    alphaSlider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(rootStyle.getPropertyValue('--rc-glass-a'), '0.16');

    // Drag & commit radius slider + concurrent WS RTT render + follow-up click must keep exact DOM node & open state
    radiusSlider.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    radiusSlider.value = '24';
    radiusSlider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    state.wsRttMs = 42;
    ctl.render(); // simulated WS tick mid-drag
    assert.strictEqual(
      menuEl.querySelector('input[type="range"][aria-label="卡片圆角"]'),
      radiusSlider,
      'WS tick mid-drag must NOT tear down active range slider'
    );
    radiusSlider.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    radiusSlider.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.strictEqual(
      menuEl.querySelector('input[type="range"][aria-label="卡片圆角"]'),
      radiusSlider,
      'slider commit must NOT destroy/recreate range DOM node'
    );
    assert.equal(state.moreMenuOpen, true, 'slider release must NOT close settings sheet');
    assert.equal(menuEl.querySelector('.rc-more-body')?.scrollTop, 140, 'slider release must NOT reset scrollTop');
    assert.equal(rootStyle.getPropertyValue('--rc-card-r'), '24px');

    // Dragging pointer from inside sheet onto dimmed backdrop must NOT close settings
    menuEl.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(state.moreMenuOpen, true, 'click on backdrop after pointerdown inside sheet must NOT close settings');

    // Re-clicking active Theme Pack resets manually dragged slider back to pack default while preserving scroll
    menuEl.querySelector('.rc-tp-card[data-theme-pack="azure-breeze"]').click();
    assert.equal(menuEl.querySelector('input[type="range"][aria-label="卡片圆角"]')?.value, '20');
    assert.equal(menuEl.querySelector('.rc-more-body')?.scrollTop, 140);
    assert.equal(menuEl.querySelector('.rc-tp-strip')?.scrollLeft, 220);

    // Navigate into 背景壁纸 subpage -> scroll down -> click wallpaper tile -> scrollTop preserved & subpage stays open
    const wpEntry = menuEl.querySelector('[data-more-section="wallpaper"]');
    assert.ok(wpEntry, 'wallpaper subpage entry must exist');
    wpEntry.click();
    assert.equal(menuEl.querySelector('.rc-more-body')?.scrollTop, 0, 'navigating to new subpage starts at top');
    menuEl.querySelector('.rc-more-body').scrollTop = 260;
    menuEl.querySelector('.rc-wp-tile[data-wp-id="wp-07"]').click();
    assert.equal(menuEl.querySelector('.rc-more-subtitle')?.textContent, '背景壁纸', 'must stay on wallpaper subpage');
    assert.equal(menuEl.querySelector('.rc-more-body')?.scrollTop, 260, 'wallpaper click must preserve scrollTop');

    const blurSlider = menuEl.querySelector('input[type="range"][aria-label="背景模糊度"]');
    assert.ok(blurSlider, 'wallpaper blur slider must render on wallpaper subpage');
    assert.equal(blurSlider.value, '4');
    assert.equal(menuEl.querySelector('.rc-tune-pv .rc-wp-img')?.getAttribute('src'), '/wallpapers/wp-07.jpg', 'wallpaper subpage also shows live preview synced to selected wallpaper');
    blurSlider.value = '8';
    blurSlider.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    blurSlider.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(menuEl.querySelector('input[type="range"][aria-label="背景模糊度"]'), blurSlider);
    assert.equal(rootStyle.getPropertyValue('--wp-blur'), '8px');
    assert.equal(menuEl.querySelector('.rc-more-body')?.scrollTop, 260);

    // Direct tap on dimmed backdrop (pointerdown + click on menuEl itself) STILL closes settings
    menuEl.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    menuEl.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(state.moreMenuOpen, false, 'direct backdrop tap must still close settings');

    // 4. Verify redesigned Light-Mode wallpaper glass CSS hooks exist in liquid-glass.css
    const css = fs.readFileSync(path.join(process.cwd(), 'remote/pwa/src/styles/liquid-glass.css'), 'utf8');
    assert.match(css, /\.rc-wp-img\{filter:blur\(var\(--wp-blur,0px\)\);transform:scale\(var\(--wp-scale,1\)\)/);
    assert.match(css, /:root\[data-wallpaper=on\]\{[^}]*--rc-glass-a/);
    assert.match(css, /\.rc-proj-group-head\{background:transparent;-webkit-backdrop-filter:none;backdrop-filter:none\}/);
    assert.match(css, /\.rc-tune-pv-card\{[^}]*--rc-card-r/);
    assert.match(css, /\.rc-chip\[aria-pressed=true\]\{background:linear-gradient\(/);
    assert.match(css, /:is\(\.rc-projects-sec-label>span,\.rc-pinned-head-label,\.rc-sec-action-btn,\.rc-inbox-inline \.rc-inbox-title\)/);
    assert.match(css, /\[data-glass="on"\] :is\([^)]*\.rc-ov-card,\.rc-inbox-card,\.rc-pinned-items \.rc-convo-item\)\{background:var\(--g-ls\)/);
    assert.match(css, /:is\(\.rc-overview-body,\.rc-inbox-inline \.rc-inbox-list,\.rc-pinned-items\)\{gap:max\(4px,var\(--rc-proj-gap/);
    assert.doesNotMatch(css, /backdrop-filter:blur\(26px\)[^}]*\.rc-pinned-items/);
    assert.match(css, /\.rc-mobile-nav-btn\[aria-pressed=true\]/);
    const inboxCss = fs.readFileSync(path.join(process.cwd(), 'remote/pwa/src/styles/inbox-view.css'), 'utf8');
    const composerCss = fs.readFileSync(path.join(process.cwd(), 'remote/pwa/src/styles/composer-controls.css'), 'utf8');
    assert.match(inboxCss, /\.rc-inbox-card\s*\{[^}]*--rc-card-r/);
    assert.match(composerCss, /\.rc-ov-card\s*\{[^}]*--rc-card-r/);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.CSS = prevCSS;
  }
});

test('custom themes save/overwrite/apply/delete all theme settings in a separate Settings card from built-in packs', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="menu" class="rc-more-menu rc-hidden"></div></body></html>', {
    url: 'http://localhost/',
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevCSS = globalThis.CSS;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = { supports: () => true };
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  try {
    // 1. Storage helpers capture & persist all 10 theme properties (including custom gallery photo)
    assert.deepEqual(readCustomThemes(), []);
    const customImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const r1 = saveCustomTheme({
      name: '深夜极透',
      theme: 'dark',
      palette: 'nebula-iris',
      glass: true,
      wallpaper: 'custom',
      customUrl: customImg,
      opacity: 44,
      blur: 7,
      radius: 23,
      surfaceAlpha: 18,
      projectGap: 11,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.updated, false);
    assert.equal(r1.theme.name, '深夜极透');
    assert.equal(r1.theme.customUrl, customImg);
    assert.equal(r1.theme.surfaceAlpha, 18);
    assert.equal(r1.theme.projectGap, 11);

    const reloaded = readCustomThemes();
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].name, '深夜极透');
    assert.equal(
      matchCustomTheme(
        {
          themePref: 'dark',
          palettePref: 'nebula-iris',
          liquidGlassPref: true,
          wallpaperId: 'custom',
          wallpaperCustomUrl: customImg,
          wallpaperOpacity: 44,
          wallpaperBlurPx: 7,
          cardRadiusPx: 23,
          surfaceAlpha: 18,
          projectGapPx: 11,
        },
        reloaded
      ),
      reloaded[0].id
    );

    // Same name updates in place rather than duplicating
    const r2 = saveCustomTheme({ ...reloaded[0], name: '深夜极透', surfaceAlpha: 22 }, reloaded);
    assert.equal(r2.ok, true);
    assert.equal(r2.updated, true);
    assert.equal(r2.list.length, 1);
    assert.equal(r2.list[0].surfaceAlpha, 22);

    // 2. Settings UI separates built-in packs and custom themes into two distinct .rc-more-group cards
    const menuEl = dom.window.document.getElementById('menu');
    const state = {
      moreMenuOpen: true,
      wsStatus: 'connected',
      hostAttached: true,
      identity: { deviceName: 'Android', role: 'steer' },
      globalPreset: 3,
      themePref: 'dark',
      palettePref: 'nebula-iris',
      liquidGlassPref: true,
      wallpaperId: 'wp-01',
      wallpaperTone: 'custom',
      wallpaperOpacity: 42,
      wallpaperBlurPx: 6,
      cardRadiusPx: 22,
      surfaceAlpha: 20,
      wallpaperCustomUrl: '',
      projectGapPx: 9,
      customThemes: [],
      activeCustomThemeId: '',
      layoutPref: 'auto',
      sidebarGroupBy: 'auto',
    };
    const syncActiveCustom = () => {
      if (!state.activeCustomThemeId) return;
      const cur = state.customThemes.find((t) => t.id === state.activeCustomThemeId);
      if (!cur) return;
      const res = saveCustomTheme(
        {
          id: cur.id,
          name: cur.name,
          theme: state.themePref,
          palette: state.palettePref,
          glass: state.liquidGlassPref,
          wallpaper: state.wallpaperId,
          customUrl: state.wallpaperId === 'custom' ? state.wallpaperCustomUrl : '',
          opacity: state.wallpaperOpacity,
          blur: state.wallpaperBlurPx,
          radius: state.cardRadiusPx,
          surfaceAlpha: state.surfaceAlpha,
          projectGap: state.projectGapPx,
        },
        state.customThemes
      );
      if (res.ok) {
        state.customThemes = res.list;
        const descEl = menuEl.querySelector(`.rc-tp-card[data-custom-theme="${cur.id}"] .rc-tp-desc`);
        if (descEl) descEl.textContent = formatCustomThemeDesc(res.theme);
      }
    };
    const applySpec = (pack, isCustom) => {
      if (!pack) return;
      state.activeCustomThemeId = isCustom ? pack.id : '';
      writeActiveCustomThemeId(state.activeCustomThemeId);
      state.themePref = pack.theme;
      state.palettePref = pack.palette;
      if (isCustom) state.liquidGlassPref = Boolean(pack.glass);
      state.wallpaperId = pack.wallpaper;
      if (pack.wallpaper === 'custom' && pack.customUrl) state.wallpaperCustomUrl = pack.customUrl;
      state.wallpaperOpacity = pack.opacity;
      state.wallpaperBlurPx = pack.blur;
      state.cardRadiusPx = pack.radius;
      state.surfaceAlpha = pack.surfaceAlpha;
      if (pack.projectGap !== undefined) state.projectGapPx = pack.projectGap;
      applyAppearanceTuning({
        wallpaperBlurPx: state.wallpaperBlurPx,
        cardRadiusPx: state.cardRadiusPx,
        surfaceAlpha: state.surfaceAlpha,
        projectGapPx: state.projectGapPx,
      });
    };
    const ctl = createMoreMenuController({
      state,
      getMenuEl: () => menuEl,
      renderMenu: renderMobileMoreMenu,
      formatPresetBadge: () => ({ label: 'TURBO' }),
      layoutButtonLabel: () => '视图: 自动',
      themeButtonLabel: () => '外观: 深色',
      writeThemePref: () => {},
      writePalettePref: () => {},
      writeLiquidGlassPref: () => {},
      onApplyThemePack: (id) => applySpec(getVisualThemePack(id), false),
      onApplyCustomTheme: (id) => applySpec(state.customThemes.find((t) => t.id === id), true),
      onSaveCustomTheme: (name) => {
        const res = saveCustomTheme(
          {
            name,
            theme: state.themePref,
            palette: state.palettePref,
            glass: state.liquidGlassPref,
            wallpaper: state.wallpaperId,
            customUrl: state.wallpaperId === 'custom' ? state.wallpaperCustomUrl : '',
            opacity: state.wallpaperOpacity,
            blur: state.wallpaperBlurPx,
            radius: state.cardRadiusPx,
            surfaceAlpha: state.surfaceAlpha,
            projectGap: state.projectGapPx,
          },
          state.customThemes
        );
        if (res.ok) {
          state.customThemes = res.list;
          state.activeCustomThemeId = res.theme.id;
          writeActiveCustomThemeId(res.theme.id);
        }
      },
      onDeleteCustomTheme: (id) => {
        const res = deleteCustomTheme(id, state.customThemes);
        if (res.ok) {
          state.customThemes = res.list;
          if (state.activeCustomThemeId === id) {
            state.activeCustomThemeId = '';
            writeActiveCustomThemeId('');
          }
        }
      },
      onThemeConfigEdited: syncActiveCustom,
      onSelectWallpaper: (id) => {
        state.wallpaperId = id;
        syncActiveCustom();
      },
      onSelectWallpaperTone: () => {},
      onSelectWallpaperOpacity: () => {},
      onSelectWallpaperBlur: () => {},
      onSelectCardRadius: (r, opts) => {
        state.cardRadiusPx = applyAppearanceTuning({ cardRadiusPx: r }).cardRadiusPx;
        if (opts?.commit) syncActiveCustom();
      },
      onSelectSurfaceAlpha: (a, opts) => {
        state.surfaceAlpha = applyAppearanceTuning({ surfaceAlpha: a }).surfaceAlpha;
        if (opts?.commit) syncActiveCustom();
      },
      onSelectProjectGap: () => {},
      onPickCustomWallpaper: () => {},
      getLayoutMode: () => 'mobile',
      alertManager: { getAlertLabel: () => '提醒: 开启', isEnabled: () => true },
      setActionNotice: () => {},
      writeLayoutPref: () => {},
      applyLayoutAttrs: () => {},
      renderSidebarList: () => {},
      renderStudioPanels: () => {},
      refreshAllData: () => {},
      handleUnpairDevice: () => {},
    });
    ctl.render();
    menuEl.querySelector('[data-more-section="appearance"]').click();

    const builtinGroup = menuEl.querySelector('[data-theme-pack="classic"]')?.closest('.rc-more-group');
    const customGroup = menuEl.querySelector('[data-save-custom-theme-open="true"]')?.closest('.rc-more-group');
    assert.ok(builtinGroup && customGroup, 'both built-in and custom theme blocks must render');
    assert.notStrictEqual(builtinGroup, customGroup, 'custom themes MUST live in a separate .rc-more-group card from classic/built-in packs');

    // Open inline save form in place -> save named theme -> renders active custom card & deselects built-in packs (even cyber-iris which shares dark+nebula-iris+wp-01)
    const openBtn = menuEl.querySelector('[data-save-custom-theme-open="true"]');
    openBtn.click();
    const nameInput = menuEl.querySelector('.rc-ct-input');
    assert.equal(nameInput.closest('.rc-ct-form').classList.contains('rc-hidden'), false);
    nameInput.value = '我的极透夜空';
    menuEl.querySelector('[data-save-custom-theme-confirm="true"]').click();

    assert.equal(state.customThemes.length, 1);
    const savedId = state.customThemes[0].id;
    assert.equal(readActiveCustomThemeId(state.customThemes), savedId);
    const savedCard = menuEl.querySelector(`.rc-tp-card[data-custom-theme="${savedId}"]`);
    assert.ok(savedCard, 'saved custom theme card must render');
    assert.equal(savedCard.getAttribute('aria-pressed'), 'true');
    const selectedBuiltins = Array.from(menuEl.querySelectorAll('.rc-tp-card[data-theme-pack][aria-pressed="true"]'));
    assert.equal(selectedBuiltins.length, 0, 'built-in/classic theme packs must NOT appear selected while a custom theme is active');
    assert.equal(state.moreMenuOpen, true);

    // Switch away to built-in light pack -> activeCustomThemeId clears, built-in pack selects, custom theme deselects
    menuEl.querySelector('.rc-tp-card[data-theme-pack="azure-breeze"]').click();
    assert.equal(state.activeCustomThemeId, '');
    assert.equal(state.themePref, 'light');
    assert.equal(state.surfaceAlpha, 54);
    assert.equal(state.wallpaperId, 'wp-04');
    assert.equal(menuEl.querySelector('.rc-tp-card[data-theme-pack="azure-breeze"]')?.getAttribute('aria-pressed'), 'true');
    assert.equal(menuEl.querySelector(`.rc-tp-card[data-custom-theme="${savedId}"]`)?.getAttribute('aria-pressed'), 'false');

    // 1-tap apply saved custom theme -> restores EVERY setting & deselects all built-in packs
    menuEl.querySelector(`.rc-tp-card[data-custom-theme="${savedId}"]`).click();
    assert.equal(state.activeCustomThemeId, savedId);
    assert.equal(state.themePref, 'dark');
    assert.equal(state.palettePref, 'nebula-iris');
    assert.equal(state.wallpaperId, 'wp-01');
    assert.equal(state.wallpaperOpacity, 42);
    assert.equal(state.wallpaperBlurPx, 6);
    assert.equal(state.cardRadiusPx, 22);
    assert.equal(state.surfaceAlpha, 20);
    assert.equal(state.projectGapPx, 9);
    assert.equal(menuEl.querySelector(`.rc-tp-card[data-custom-theme="${savedId}"]`)?.getAttribute('aria-pressed'), 'true');
    assert.equal(
      menuEl.querySelectorAll('.rc-tp-card[data-theme-pack][aria-pressed="true"]').length,
      0,
      'clicking custom theme must clear selection on all built-in packs'
    );

    // Editing theme config while custom theme is active AUTO-SAVES into that custom theme!
    const alphaSl = menuEl.querySelector('input[type="range"][aria-label="卡片通透度"]');
    alphaSl.value = '28';
    alphaSl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    alphaSl.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    const radiusSl = menuEl.querySelector('input[type="range"][aria-label="卡片圆角"]');
    radiusSl.value = '24';
    radiusSl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    radiusSl.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    // Switch theme mode to light while custom theme is active -> also auto-saves & keeps custom theme selected
    menuEl.querySelector('.rc-theme-seg-btn[data-theme-opt="light"]').click();
    assert.equal(menuEl.querySelector(`.rc-tp-card[data-custom-theme="${savedId}"]`)?.getAttribute('aria-pressed'), 'true');
    assert.equal(menuEl.querySelectorAll('.rc-tp-card[data-theme-pack][aria-pressed="true"]').length, 0);
    const persisted = readCustomThemes();
    assert.equal(persisted[0].surfaceAlpha, 28, 'slider change under active custom theme must auto-save surfaceAlpha');
    assert.equal(persisted[0].radius, 24, 'slider change under active custom theme must auto-save radius');
    assert.equal(persisted[0].theme, 'light', 'theme mode change under active custom theme must auto-save theme');

    // Switch away to azure-breeze and back to custom theme -> auto-saved edits are preserved!
    menuEl.querySelector('.rc-tp-card[data-theme-pack="azure-breeze"]').click();
    assert.equal(state.surfaceAlpha, 54);
    menuEl.querySelector(`.rc-tp-card[data-custom-theme="${savedId}"]`).click();
    assert.equal(state.themePref, 'light');
    assert.equal(state.surfaceAlpha, 28);
    assert.equal(state.cardRadiusPx, 24);

    // 2-step delete on corner button
    const delBtn = menuEl.querySelector(`[data-del-custom-theme="${savedId}"]`);
    assert.ok(delBtn);
    delBtn.click();
    assert.equal(state.customThemes.length, 1, 'first delete click must only arm confirmation');
    assert.equal(delBtn.getAttribute('data-confirm'), 'true');
    assert.equal(delBtn.textContent, '删?');
    delBtn.click();
    assert.equal(state.customThemes.length, 0, 'second delete click must delete custom theme');
    assert.equal(state.activeCustomThemeId, '', 'deleting active custom theme must clear activeCustomThemeId');
    assert.equal(menuEl.querySelector(`[data-custom-theme="${savedId}"]`), null);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.CSS = prevCSS;
  }
});

test('Settings range sliders ignore vertical scroll touches and stationary taps, while allowing intentional horizontal drag', () => {
  const glassCss = fs.readFileSync(path.resolve('remote/pwa/src/styles/liquid-glass.css'), 'utf8');
  assert.match(glassCss, /\.rc-range\{[^}]*touch-action:pan-y/, '.rc-range must allow native pan-y vertical scrolling');

  const dom = new JSDOM('<!doctype html><html><body><div id="menu"></div></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevCSS = globalThis.CSS;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = { supports: () => true };

  const mkTouchEv = (type, clientX, clientY, { cancelable = true } = {}) => {
    const ev = new dom.window.Event(type, { bubbles: true, cancelable });
    Object.defineProperty(ev, 'touches', { value: type === 'touchend' || type === 'touchcancel' ? [] : [{ clientX, clientY }] });
    return ev;
  };
  const mkPtrEv = (type, pointerType = 'touch') => {
    const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'pointerType', { value: pointerType });
    return ev;
  };

  try {
    const menuEl = dom.window.document.getElementById('menu');
    const alphaEvents = [];
    const opacityEvents = [];

    // 1. Test buildRangeSliderBlock slider (卡片通透度) inside appearance section
    renderMobileMoreMenu(menuEl, {
      open: true,
      section: 'appearance',
      themePref: 'dark',
      paletteId: 'default',
      liquidGlassWanted: true,
      liquidGlassEffective: true,
      wallpaperId: 'wp-01',
      surfaceAlpha: 64,
      cardRadiusPx: 18,
      projectGapPx: 6,
      onSelectSurfaceAlpha: (v, o) => alphaEvents.push({ v, commit: Boolean(o?.commit) }),
      onSelectCardRadius: () => {},
      onSelectProjectGap: () => {},
    });

    const alphaSl = menuEl.querySelector('input.rc-range[aria-label="卡片通透度"]');
    assert.ok(alphaSl, 'surface alpha slider must exist');
    const alphaPill = alphaSl.closest('.rc-more-seg-block')?.querySelector('.rc-range-val');
    assert.equal(alphaSl.value, '64');
    assert.equal(alphaPill?.textContent, '64%');
    alphaSl.getBoundingClientRect = () => ({ left: 0, width: 220, top: 0, height: 28, right: 220, bottom: 28 });

    // 1a. Vertical scroll touch gesture (even if Chromium tries to jump value on pointerdown/touchstart)
    alphaSl.dispatchEvent(mkPtrEv('pointerdown', 'touch'));
    alphaSl.dispatchEvent(mkTouchEv('touchstart', 110, 200));
    alphaSl.value = '20';
    alphaSl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const vMove = mkTouchEv('touchmove', 112, 224);
    alphaSl.dispatchEvent(vMove);
    assert.equal(vMove.defaultPrevented, false, 'vertical scroll gesture must NOT preventDefault');
    alphaSl.dispatchEvent(mkTouchEv('touchend', 112, 224));
    alphaSl.value = '20';
    alphaSl.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(alphaSl.value, '64', 'vertical scroll must revert slider back to original value');
    assert.equal(alphaPill?.textContent, '64%', 'value pill must stay untouched on vertical scroll');
    assert.equal(alphaEvents.length, 0, 'vertical scroll must never trigger onSelect');

    // 1b. Stationary accidental tap (e.g. thumb stopping scroll inertia)
    alphaSl.dispatchEvent(mkTouchEv('touchstart', 30, 200));
    alphaSl.value = '15';
    alphaSl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    alphaSl.dispatchEvent(mkTouchEv('touchend', 30, 200));
    alphaSl.value = '15';
    alphaSl.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(alphaSl.value, '64', 'stationary tap must not jump slider value');
    assert.equal(alphaEvents.length, 0, 'stationary tap must never trigger onSelect');

    // 1c. Intentional horizontal touch drag updates live & commits on touchend
    alphaSl.dispatchEvent(mkTouchEv('touchstart', 110, 200));
    const hMove1 = mkTouchEv('touchmove', 150, 202);
    alphaSl.dispatchEvent(hMove1);
    assert.equal(hMove1.defaultPrevented, true, 'horizontal slider scrub must preventDefault to lock axis');
    const hMove2 = mkTouchEv('touchmove', 170, 204);
    alphaSl.dispatchEvent(hMove2);
    alphaSl.dispatchEvent(mkTouchEv('touchend', 170, 204));
    assert.ok(alphaEvents.some((e) => e.commit === false), 'horizontal drag must emit live updates');
    const committed = alphaEvents.filter((e) => e.commit === true);
    assert.equal(committed.length, 1, 'horizontal drag must commit exactly once on touchend');
    // x=170 on [10..210] => ratio 160/200 = 0.8 => 12 + 0.8*(95-12) = 78.4 => 78
    assert.equal(committed[0].v, 78);
    assert.equal(alphaSl.value, '78');
    assert.equal(alphaPill?.textContent, '78%');

    // 1d. Cancelled horizontal drag (touchcancel mid-scrub) reverts value & pill without committing
    const countBeforeCancel = alphaEvents.length;
    alphaSl.dispatchEvent(mkTouchEv('touchstart', 170, 200));
    alphaSl.dispatchEvent(mkTouchEv('touchmove', 50, 201));
    assert.notEqual(alphaSl.value, '78');
    alphaSl.dispatchEvent(mkTouchEv('touchcancel', 50, 201));
    assert.equal(alphaSl.value, '78', 'touchcancel must revert slider value to last committed value');
    assert.equal(alphaPill?.textContent, '78%', 'touchcancel must revert pill text to last committed value');
    assert.equal(alphaEvents.slice(countBeforeCancel).some((e) => e.commit), false, 'touchcancel must never commit');

    // 2. Test 背景遮罩浓度 slider in wallpaper section (separate builder path)
    renderMobileMoreMenu(menuEl, {
      open: true,
      section: 'wallpaper',
      wallpaperId: 'wp-01',
      wallpaperOpacity: 82,
      wallpaperBlurPx: 4,
      onSelectWallpaper: () => {},
      onSelectWallpaperOpacity: (v, o) => opacityEvents.push({ v, commit: Boolean(o?.commit) }),
      onSelectWallpaperBlur: () => {},
    });
    const opSl = menuEl.querySelector('input.rc-range[aria-label="背景遮罩浓度"]');
    assert.ok(opSl, 'background opacity slider must exist');
    opSl.getBoundingClientRect = () => ({ left: 0, width: 220, top: 0, height: 28, right: 220, bottom: 28 });

    // Vertical scroll on opacity slider -> ignored
    opSl.dispatchEvent(mkTouchEv('touchstart', 100, 150));
    opSl.value = '35';
    opSl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    opSl.dispatchEvent(mkTouchEv('touchmove', 102, 180));
    opSl.dispatchEvent(mkTouchEv('touchend', 102, 180));
    assert.equal(opSl.value, '82');
    assert.equal(opacityEvents.length, 0);

    // Horizontal drag on opacity slider -> commits mapped value
    opSl.dispatchEvent(mkTouchEv('touchstart', 110, 150));
    opSl.dispatchEvent(mkTouchEv('touchmove', 60, 151));
    opSl.dispatchEvent(mkTouchEv('touchend', 60, 151));
    // x=60 on [10..210] => ratio 50/200 = 0.25 => 20 + 0.25*(100-20) = 40
    assert.equal(opSl.value, '40');
    assert.equal(opacityEvents.at(-1)?.v, 40);
    assert.equal(opacityEvents.at(-1)?.commit, true);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.CSS = prevCSS;
  }
});

test('Custom themes capture all Display & Interface settings and auto-backfill missing fields on legacy data when opening Appearance', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="menu"></div></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevCSS = globalThis.CSS;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = { supports: () => true };
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  try {
    // 1. Seed legacy custom themes in localStorage WITHOUT listStyle, layout, glassLevel, composerFooter
    const legacyRecords = [
      {
        id: 'ct-legacy-1',
        name: '老版本主题',
        theme: 'dark',
        palette: 'nebula-iris',
        glass: true,
        wallpaper: 'wp-01',
        customUrl: '',
        opacity: 44,
        blur: 6,
        radius: 20,
        surfaceAlpha: 24,
        projectGap: 8,
      },
      {
        id: 'ct-legacy-2',
        name: '部分字段老主题',
        theme: 'light',
        palette: 'slate-cobalt',
        glass: true,
        wallpaper: 'wp-04',
        customUrl: '',
        opacity: 50,
        blur: 4,
        radius: 18,
        surfaceAlpha: 52,
        projectGap: 6,
        composerFooter: { context: false }, // missing speed & quota
      },
    ];
    dom.window.localStorage.setItem(WALLPAPER_STORAGE_KEYS.customThemes, JSON.stringify(legacyRecords));

    const menuEl = dom.window.document.getElementById('menu');
    const state = {
      moreMenuOpen: true,
      wsStatus: 'connected',
      hostAttached: true,
      identity: { deviceName: 'Android', role: 'steer' },
      globalPreset: 3,
      themePref: 'light',
      palettePref: 'moss-studio',
      sidebarGroupBy: 'recent',
      layoutPref: 'desktop',
      liquidGlassPref: true,
      liquidGlassLevel: 'high',
      wallpaperId: 'wp-07',
      wallpaperTone: 'custom',
      wallpaperOpacity: 52,
      wallpaperBlurPx: 4,
      cardRadiusPx: 20,
      surfaceAlpha: 56,
      wallpaperCustomUrl: '',
      projectGapPx: 6,
      composerFooterVis: { context: true, speed: false, quota: true },
      customThemes: readCustomThemes(),
      activeCustomThemeId: '',
    };

    const captureSnapshot = (extra = {}) => ({
      theme: state.themePref,
      palette: state.palettePref,
      listStyle: state.sidebarGroupBy,
      layout: state.layoutPref,
      glass: state.liquidGlassPref,
      glassLevel: state.liquidGlassLevel,
      wallpaper: state.wallpaperId,
      customUrl: state.wallpaperId === 'custom' ? state.wallpaperCustomUrl : '',
      opacity: state.wallpaperOpacity,
      blur: state.wallpaperBlurPx,
      radius: state.cardRadiusPx,
      surfaceAlpha: state.surfaceAlpha,
      projectGap: state.projectGapPx,
      composerFooter: { ...state.composerFooterVis },
      ...extra,
    });

    const ensureBackfilled = () => {
      const res = backfillCustomThemes(captureSnapshot());
      if (!res.changed) return false;
      state.customThemes = res.list;
      return true;
    };

    const syncActiveCustom = () => {
      ensureBackfilled();
      if (!state.activeCustomThemeId) return;
      const cur = state.customThemes.find((t) => t.id === state.activeCustomThemeId);
      if (!cur) return;
      const res = saveCustomTheme(captureSnapshot({ id: cur.id, name: cur.name }), state.customThemes);
      if (res.ok) state.customThemes = res.list;
    };

    const applySpec = (pack, isCustom) => {
      if (!pack) return;
      state.activeCustomThemeId = isCustom ? pack.id : '';
      writeActiveCustomThemeId(state.activeCustomThemeId);
      state.themePref = pack.theme;
      state.palettePref = pack.palette;
      if (isCustom) {
        state.liquidGlassPref = pack.glass !== false;
        state.liquidGlassLevel = applyLiquidGlassLevel(pack.glassLevel);
        state.layoutPref = normalizeLayoutPref(pack.layout);
        state.sidebarGroupBy = normalizeListStyle(pack.listStyle);
        state.composerFooterVis = saveComposerFooterVis(normalizeComposerFooter(pack.composerFooter));
      }
      state.wallpaperId = pack.wallpaper;
      state.wallpaperOpacity = pack.opacity;
      state.wallpaperBlurPx = pack.blur;
      state.cardRadiusPx = pack.radius;
      state.surfaceAlpha = pack.surfaceAlpha;
      if (pack.projectGap !== undefined) state.projectGapPx = pack.projectGap;
    };

    const ctl = createMoreMenuController({
      state,
      getMenuEl: () => menuEl,
      renderMenu: renderMobileMoreMenu,
      formatPresetBadge: () => ({ label: 'TURBO' }),
      layoutButtonLabel: (v) => `视图: ${v}`,
      themeButtonLabel: (v) => `外观: ${v}`,
      writeThemePref: () => {},
      writePalettePref: () => {},
      writeLiquidGlassPref: () => {},
      onSelectGlassLevel: (lvl) => {
        state.liquidGlassLevel = applyLiquidGlassLevel(lvl);
        syncActiveCustom();
      },
      onApplyThemePack: (id) => applySpec(getVisualThemePack(id), false),
      onApplyCustomTheme: (id) => {
        ensureBackfilled();
        applySpec(state.customThemes.find((t) => t.id === id), true);
      },
      onSaveCustomTheme: (name) => {
        ensureBackfilled();
        const res = saveCustomTheme(captureSnapshot({ name }), state.customThemes);
        if (res.ok) {
          state.customThemes = res.list;
          state.activeCustomThemeId = res.theme.id;
          writeActiveCustomThemeId(res.theme.id);
        }
      },
      onDeleteCustomTheme: (id) => {
        const res = deleteCustomTheme(id, state.customThemes);
        if (res.ok) state.customThemes = res.list;
      },
      onOpenAppearanceSection: ensureBackfilled,
      onThemeConfigEdited: syncActiveCustom,
      onSelectWallpaper: (id) => {
        state.wallpaperId = id;
        syncActiveCustom();
      },
      onSelectWallpaperTone: () => {},
      onSelectWallpaperOpacity: () => {},
      onSelectWallpaperBlur: () => {},
      onSelectCardRadius: () => {},
      onSelectSurfaceAlpha: () => {},
      onSelectProjectGap: () => {},
      onToggleSidebarGroupBy: () => {
        const order = ['auto', 'project', 'recent'];
        state.sidebarGroupBy = order[(order.indexOf(state.sidebarGroupBy) + 1) % order.length];
      },
      getLayoutMode: () => 'mobile',
      alertManager: { getAlertLabel: () => '提醒: 开启', isEnabled: () => true },
      setActionNotice: () => {},
      writeLayoutPref: () => {},
      applyLayoutAttrs: () => {},
      renderSidebarList: () => {},
      renderStudioPanels: () => {},
      syncComposerControls: () => {},
      refreshAllData: () => {},
      handleUnpairDevice: () => {},
    });

    // 2. Open「显示与界面」for the first time -> legacy custom themes must backfill missing fields from current live values!
    ctl.render();
    menuEl.querySelector('[data-more-section="appearance"]').click();

    const rawAfter = JSON.parse(dom.window.localStorage.getItem(WALLPAPER_STORAGE_KEYS.customThemes));
    assert.equal(rawAfter.length, 2);
    assert.equal(rawAfter[0].id, 'ct-legacy-1');
    assert.equal(rawAfter[0].listStyle, 'recent', 'missing listStyle must backfill from current sidebarGroupBy');
    assert.equal(rawAfter[0].layout, 'desktop', 'missing layout must backfill from current layoutPref');
    assert.equal(rawAfter[0].glassLevel, 'high', 'missing glassLevel must backfill from current liquidGlassLevel');
    assert.deepEqual(rawAfter[0].composerFooter, { context: true, speed: false, quota: true }, 'missing composerFooter must backfill from current composerFooterVis');
    // Existing fields on legacy theme must remain intact
    assert.equal(rawAfter[0].theme, 'dark');
    assert.equal(rawAfter[0].palette, 'nebula-iris');
    assert.equal(rawAfter[0].surfaceAlpha, 24);

    // Partial legacy composerFooter keeps existing context:false and backfills missing speed & quota
    assert.deepEqual(rawAfter[1].composerFooter, { context: false, speed: false, quota: true });

    // Second backfill check after live values change must be a no-op (does NOT overwrite already-present fields)
    state.sidebarGroupBy = 'project';
    state.liquidGlassLevel = 'low';
    const second = backfillCustomThemes(captureSnapshot());
    assert.equal(second.changed, false, 'already-backfilled custom themes must not be overwritten');
    assert.equal(second.list[0].listStyle, 'recent');
    assert.equal(second.list[0].glassLevel, 'high');

    // 3. Apply backfilled custom theme -> restores all 14 settings including listStyle, layout, glassLevel, composerFooter
    menuEl.querySelector('.rc-tp-card[data-custom-theme="ct-legacy-1"]').click();
    assert.equal(state.activeCustomThemeId, 'ct-legacy-1');
    assert.equal(state.themePref, 'dark');
    assert.equal(state.sidebarGroupBy, 'recent');
    assert.equal(state.layoutPref, 'desktop');
    assert.equal(state.liquidGlassLevel, 'high');
    assert.deepEqual(state.composerFooterVis, { context: true, speed: false, quota: true });

    // 4. Editing glassLevel, listStyle, composerFooter, and layout under active custom theme auto-saves every one!
    menuEl.querySelector('.rc-theme-seg-btn[data-glass-level-opt="low"]').click();
    assert.equal(readCustomThemes()[0].glassLevel, 'low', 'changing glassLevel must auto-save into active custom theme');

    // Click 列表风格 row -> cycles recent -> auto
    const listRow = Array.from(menuEl.querySelectorAll('.rc-more-row')).find((n) => n.textContent.includes('列表风格'));
    assert.ok(listRow);
    listRow.click();
    assert.equal(state.sidebarGroupBy, 'auto');
    assert.equal(readCustomThemes()[0].listStyle, 'auto', 'changing listStyle must auto-save into active custom theme');

    // Navigate into 输入框底栏显示 sub-page -> toggle 剩余额度 -> auto-saves
    menuEl.querySelector('[data-more-section="composerFooter"]').click();
    const quotaRow = Array.from(menuEl.querySelectorAll('.rc-more-row')).find((n) => n.textContent.includes('显示剩余额度'));
    assert.ok(quotaRow);
    quotaRow.click();
    assert.deepEqual(readCustomThemes()[0].composerFooter, { context: true, speed: false, quota: false });

    // Navigate back -> click 视图模式 -> cycles desktop -> mobile -> auto-saves
    menuEl.querySelector('.rc-more-back-btn').click();
    const layoutRow = Array.from(menuEl.querySelectorAll('.rc-more-row')).find((n) => n.textContent.includes('视图'));
    assert.ok(layoutRow);
    layoutRow.click();
    assert.equal(state.layoutPref, 'mobile');
    assert.equal(readCustomThemes()[0].layout, 'mobile', 'changing layout must auto-save into active custom theme');

    // 5. Switch to ct-legacy-2 and back to ct-legacy-1 -> all newly auto-saved fields restore accurately!
    ctl.render();
    state.moreMenuOpen = true;
    ctl.render();
    menuEl.querySelector('[data-more-section="appearance"]').click();
    menuEl.querySelector('.rc-tp-card[data-custom-theme="ct-legacy-2"]').click();
    assert.equal(state.layoutPref, 'desktop');
    assert.equal(state.liquidGlassLevel, 'high');
    assert.deepEqual(state.composerFooterVis, { context: false, speed: false, quota: true });

    menuEl.querySelector('.rc-tp-card[data-custom-theme="ct-legacy-1"]').click();
    assert.equal(state.layoutPref, 'mobile');
    assert.equal(state.sidebarGroupBy, 'auto');
    assert.equal(state.liquidGlassLevel, 'low');
    assert.deepEqual(state.composerFooterVis, { context: true, speed: false, quota: false });
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.CSS = prevCSS;
  }
});
