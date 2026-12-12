import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { saveComposerFooterVis } from '../remote/pwa/src/mobile-enhancements.mjs';
import { createMoreMenuController } from '../remote/pwa/src/more-menu.mjs';
import { renderMobileMoreMenu } from '../remote/pwa/src/studio-panel.mjs';
import { renderFilterChipsView, renderSidebarListView } from '../remote/pwa/src/sidebar-view.mjs';
import {
  WALLPAPER_STORAGE_KEYS, applyBrightnessPrefs, applyLiquidGlassLevel, backfillCustomThemes,
  deleteCustomTheme, formatBrightnessDelta, formatCustomThemeDesc, getVisualThemePack,
  normalizeBrightnessDarkOnly, normalizeBrightnessDelta, normalizeBrightnessFixed, normalizeBrightnessMode,
  normalizeComposerFooter, normalizeLayoutPref, normalizeListStyle, readCustomThemes,
  readInitialBrightnessPrefs, saveCustomTheme, writeActiveCustomThemeId, writeBrightnessPrefs,
} from '../remote/pwa/src/wallpaper.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

test('Unread filter tab works for both AGY and GPT/Codex with project headers, and filtered results support project & pinned expand/collapse', () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="fr"></div><div id="gr"></div><div id="pf"></div><div id="list"></div></body></html>',
    { url: 'http://localhost/' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const refs = {
      filterRow: dom.window.document.getElementById('fr'),
      groupRow: dom.window.document.getElementById('gr'),
      projFilterRow: dom.window.document.getElementById('pf'),
      sidebarList: dom.window.document.getElementById('list'),
    };
    const makeState = (engine = 'agy') => ({
      activeEngine: engine,
      filter: 'all',
      sidebarGroupBy: 'project',
      includeSubagents: false,
      searchQuery: '',
      selectedProjectId: '',
      selectedId: '',
      pinnedCollapsed: true,
      collapsedProjects: new Set(['p-a', 'p-b']),
      expandedProjectGroups: new Set(),
      mobileTab: 'chats',
      studioOverview: {
        projects: [
          { id: 'p-a', name: 'AlphaProj' },
          { id: 'p-b', name: 'BetaProj' },
          { id: 'p-c', name: 'EmptyProj' },
        ],
        worktreeByCid: {},
      },
      conversations: [
        { id: 'c-pin-u', title: 'Pinned Unread', pinned: true, status: 'IDLE', projectId: 'p-a', lastModifiedTime: '2026-12-08T07:05:00Z' },
        { id: 'c-a-u', title: 'Alpha Unread', status: 'IDLE', projectId: 'p-a', lastModifiedTime: '2026-12-08T07:04:00Z' },
        { id: 'c-a-r', title: 'Alpha Read', status: 'IDLE', projectId: 'p-a', lastModifiedTime: '2026-12-08T07:03:00Z' },
        { id: 'c-b-u', title: 'Beta Unread', status: 'IDLE', projectId: 'p-b', lastModifiedTime: '2026-12-08T07:02:30Z' },
        { id: 'c-b-w', title: 'Beta Waiting', status: 'WAITING', waitingSteps: [{ stepIndex: 1 }], projectId: 'p-b', lastModifiedTime: '2026-12-08T07:02:00Z' },
        { id: 'c-b-bg', title: 'Beta Bg Task', status: 'IDLE', backgroundRunning: true, projectId: 'p-b', lastModifiedTime: '2026-12-08T07:01:30Z' },
        { id: 'c-c-run', title: 'EmptyProj Running', status: 'RUNNING', projectId: 'p-c', lastModifiedTime: '2026-12-08T07:01:00Z' },
      ],
    });
    const unreadSet = new Set(['c-pin-u', 'c-a-u', 'c-b-u', 'c-b-bg', 'c-b-w', 'c-c-run']);

    for (const engine of ['agy', 'codex']) {
      const st = makeState(engine);
      const renderAll = () => {
        renderFilterChipsView({ state: st, refs, resolvedLayoutMode: 'mobile', unreadIds: unreadSet, onSelectFilter: (id) => { st.filter = id; renderAll(); } });
        renderSidebarListView({ state: st, refs, resolvedLayoutMode: 'mobile', unreadIds: unreadSet, onToggleCollapseProject: (k) => { st.collapsedProjects.has(k) ? st.collapsedProjects.delete(k) : st.collapsedProjects.add(k); renderAll(); }, onToggleCollapsePinned: () => { st.pinnedCollapsed = !st.pinnedCollapsed; renderAll(); } });
      };
      renderAll();
      const unreadChip = refs.filterRow.querySelector('.rc-chip[data-filter="unread"]');
      assert.ok(unreadChip, `${engine}: 未读 tab chip must render`);
      // Codex terminals can keep running after the reply is complete. AGY waits for task completion.
      const unreadCount = engine === 'codex' ? 4 : 3;
      assert.equal(unreadChip.textContent, `未读 (${unreadCount})`);

      // 1. Click 未读 tab -> filters to unread items, keeps matching projects (AlphaProj, BetaProj) expanded despite collapsedProjects
      unreadChip.click();
      assert.equal(st.filter, 'unread');
      assert.equal(refs.filterRow.querySelector('.rc-chip[data-filter="unread"]')?.getAttribute('aria-pressed'), 'true');
      const grpNames = Array.from(refs.sidebarList.querySelectorAll('.rc-proj-group-name')).map((n) => n.textContent);
      assert.deepEqual(grpNames, ['AlphaProj', 'BetaProj'], `${engine}: matching projects must appear in 未读 filter`);
      const unreadRows = Array.from(refs.sidebarList.querySelectorAll('.rc-convo-item'), (row) => row.textContent);
      assert.equal(unreadRows.length, unreadCount);
      assert.equal(unreadRows.some((text) => text.includes('Beta Bg Task')), engine === 'codex');
      assert.doesNotMatch(unreadRows.join(' '), /Beta Waiting|EmptyProj Running|Alpha Read/);

      // Click AlphaProj header in 未读 filter -> collapses AlphaProj without mutating normal collapsedProjects; click again -> expands
      refs.sidebarList.querySelectorAll('.rc-proj-group-head')[0].click();
      assert.equal(refs.sidebarList.querySelectorAll('.rc-proj-group')[0].getAttribute('data-collapsed'), 'true');
      assert.equal(refs.sidebarList.querySelectorAll('.rc-convo-item').length, unreadCount - 1, `${engine}: collapsing AlphaProj hides its unread item`);
      refs.sidebarList.querySelectorAll('.rc-proj-group-head')[0].click();
      assert.equal(refs.sidebarList.querySelectorAll('.rc-proj-group')[0].getAttribute('data-collapsed'), 'false');
      assert.equal(refs.sidebarList.querySelectorAll('.rc-convo-item').length, unreadCount, `${engine}: expanding AlphaProj restores its unread item`);

      // Pinned section also collapses & expands inside filter results
      refs.sidebarList.querySelector('.rc-pinned-head').click();
      assert.equal(refs.sidebarList.querySelector('.rc-pinned-section').getAttribute('data-collapsed'), 'true');
      refs.sidebarList.querySelector('.rc-pinned-head').click();
      assert.equal(refs.sidebarList.querySelector('.rc-pinned-section').getAttribute('data-collapsed'), 'false');

      // 2. Search & selectedProjectId filters share exact same expand/collapse interaction
      st.filter = 'all';
      st.searchQuery = 'Alpha';
      renderAll();
      assert.equal(refs.sidebarList.querySelector('.rc-proj-group').getAttribute('data-collapsed'), 'false');
      refs.sidebarList.querySelector('.rc-proj-group-head').click();
      assert.equal(refs.sidebarList.querySelector('.rc-proj-group').getAttribute('data-collapsed'), 'true', `${engine}: search filter project must collapse on click`);
      refs.sidebarList.querySelector('.rc-proj-group-head').click();
      assert.equal(refs.sidebarList.querySelector('.rc-proj-group').getAttribute('data-collapsed'), 'false', `${engine}: search filter project must re-expand on click`);

      st.searchQuery = '';
      st.selectedProjectId = 'p-a';
      renderAll();
      refs.sidebarList.querySelector('.rc-proj-group-head').click();
      assert.equal(refs.sidebarList.querySelector('.rc-proj-group').getAttribute('data-collapsed'), 'true', `${engine}: project filter must collapse on click`);

      // Returning to 全部 preserves original persisted collapsedProjects
      st.selectedProjectId = '';
      renderAll();
      assert.equal(st.collapsedProjects.has('p-a'), true);
      assert.equal(refs.sidebarList.querySelectorAll('.rc-proj-group')[0].getAttribute('data-collapsed'), 'true');
    }
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('new-chat modal displays active project path for AGY/Codex, updates live on switch, and adapts to Liquid Glass CSS', async () => {
  const { renderNewChatModal, createNewChatController } = await import('../remote/pwa/src/mobile-enhancements.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const host = dom.window.document.getElementById('host');
    let selectedPid = 'p-agy';
    const projects = [
      { id: 'p-agy', name: 'agy-studio', rootPath: 'C:\\soft\\projects\\agy-studio', shortPath: 'C:\\soft\\projects\\agy-studio' },
      { id: 'p-short', name: 'notes', shortPath: '~\\Documents\\notes' },
      { id: 'p-empty', name: 'virtual-sidecar' },
    ];
    renderNewChatModal(host, {
      open: true,
      projects,
      selectedProjectId: selectedPid,
      online: true,
      onProjectChange: (pid) => { selectedPid = pid; },
    });

    const pathRow = host.querySelector('[data-role="new-chat-project-path"]');
    const pathText = host.querySelector('.rc-modal-proj-path-text');
    const selectEl = host.querySelector('select.rc-select');
    assert.ok(pathRow && pathText && selectEl);
    assert.equal(pathRow.classList.contains('rc-hidden'), false);
    assert.equal(pathRow.getAttribute('data-empty'), 'false');
    assert.equal(pathText.textContent, 'C:\\soft\\projects\\agy-studio');
    assert.equal(pathRow.getAttribute('title'), 'C:\\soft\\projects\\agy-studio');

    // Live project switch updates path synchronously without waiting for external re-render
    selectEl.value = 'p-short';
    selectEl.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(selectedPid, 'p-short');
    assert.equal(pathRow.classList.contains('rc-hidden'), false);
    assert.equal(pathText.textContent, '~\\Documents\\notes');

    // Project without bound folder shows explicit muted fallback
    selectEl.value = 'p-empty';
    selectEl.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(pathRow.classList.contains('rc-hidden'), false);
    assert.equal(pathRow.getAttribute('data-empty'), 'true');
    assert.equal(pathText.textContent, '未绑定本地目录');

    // Independent chat hides path row cleanly
    selectEl.value = '';
    selectEl.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(pathRow.classList.contains('rc-hidden'), true);

    // AGY createNewChatController merges tapProjects + studioOverview.projects so all sidebar projects keep paths
    const agyHost = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(agyHost);
    const agyCtrl = createNewChatController({
      state: {
        hostAttached: true,
        wsStatus: 'connected',
        newChatOpen: true,
        newChatProjectId: 'p-tap-only',
        newChatPrompt: '',
        newChatBusy: false,
        newChatError: '',
        newChatTurboConfirmed: false,
        globalPreset: 1,
        tapProjects: [{ id: 'p-tap-only', name: 'sample-app', rootPath: 'C:\\soft\\projects\\sample-app', shortPath: 'C:\\soft\\projects\\sample-app' }],
        studioOverview: { projects: [{ id: 'p-agy', name: 'agy-studio', rootPath: 'C:\\soft\\projects\\agy-studio', shortPath: 'C:\\soft\\projects\\agy-studio' }] },
      },
      getRefs: () => ({ newChatModal: agyHost }),
      getWsClient: () => null,
      canSteer: () => true,
      isTurboPreset: () => false,
      createIdempotencyKey: () => 'k1',
      uuidRe: /^.+$/,
      setActionNotice: () => {},
      selectConversation: () => {},
      refreshAllData: () => {},
    });
    agyCtrl.render();
    assert.equal(agyHost.querySelector('.rc-modal-proj-path-text')?.textContent, 'C:\\soft\\projects\\sample-app');

    // CSS theme & Liquid Glass adaptation invariants
    const composerCss = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/composer-controls.css'), 'utf8');
    const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/liquid-glass.css'), 'utf8');
    assert.match(composerCss, /\.rc-modal-proj-path\s*\{/);
    assert.match(composerCss, /\.rc-select option\s*\{/);
    assert.match(glassCss, /\.rc-modal-card\s+:is\(\.rc-select,\.rc-modal-textarea\)\{background:var\(--g-ls\)/);
    assert.match(glassCss, /\.rc-modal-proj-path\{background:color-mix\(in srgb,var\(--rc-fg\) 6%,transparent\);border-color:var\(--g-lbd\)/);
    const modalGlassLines = glassCss.split(/\r?\n/).filter((line) => line.includes('.rc-modal-')).join('\n');
    assert.equal(/color-mix\([^;]*var\(--g-ls\)/.test(modalGlassLines), false, 'modal rules must not pass gradient var(--g-ls) into color-mix()');
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('App brightness settings normalize, persist, sync with Android native bridge, and follow custom themes with legacy backfill', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="menu"></div></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevCSS = globalThis.CSS;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = { supports: () => true };
  dom.window.matchMedia = (q) => ({
    matches: q.includes('prefers-color-scheme: dark'),
    addEventListener() {},
    removeEventListener() {},
  });

  try {
    // 1. Normalizers & localStorage round-trip
    assert.equal(normalizeBrightnessMode('DELTA'), 'delta');
    assert.equal(normalizeBrightnessMode('fixed'), 'fixed');
    assert.equal(normalizeBrightnessMode('invalid'), 'system');
    assert.equal(normalizeBrightnessDelta(999), 50);
    assert.equal(normalizeBrightnessDelta(-999), -30);
    assert.equal(normalizeBrightnessDelta('bad'), 15);
    assert.equal(normalizeBrightnessFixed(0), 5);
    assert.equal(normalizeBrightnessFixed(200), 100);
    assert.equal(normalizeBrightnessDarkOnly(false), false);
    assert.equal(normalizeBrightnessDarkOnly('0'), false);
    assert.equal(normalizeBrightnessDarkOnly(undefined), true);
    assert.equal(formatBrightnessDelta(15), '+15%');
    assert.equal(formatBrightnessDelta(0), '0%');
    assert.equal(formatBrightnessDelta(-10), '-10%');

    writeBrightnessPrefs({ brightnessMode: 'delta', brightnessDelta: 20, brightnessFixed: 55, brightnessDarkOnly: false });
    assert.deepEqual(readInitialBrightnessPrefs(), {
      brightnessMode: 'delta',
      brightnessDelta: 20,
      brightnessFixed: 55,
      brightnessDarkOnly: false,
    });
    // Reset to defaults for UI test
    writeBrightnessPrefs({ brightnessMode: 'system', brightnessDelta: 15, brightnessFixed: 45, brightnessDarkOnly: true });

    // 2. Hidden outside Android native app (or older APK without setAppBrightness)
    const menuEl = dom.window.document.getElementById('menu');
    const state = {
      moreMenuOpen: true,
      wsStatus: 'connected',
      hostAttached: true,
      identity: { deviceName: 'Android', role: 'steer' },
      globalPreset: 1,
      themePref: 'dark',
      palettePref: 'default',
      sidebarGroupBy: 'auto',
      layoutPref: 'auto',
      liquidGlassPref: true,
      liquidGlassLevel: 'medium',
      wallpaperId: 'none',
      wallpaperTone: 'balanced',
      wallpaperOpacity: 82,
      wallpaperBlurPx: 0,
      cardRadiusPx: 18,
      surfaceAlpha: 64,
      wallpaperCustomUrl: '',
      projectGapPx: 6,
      brightnessMode: 'system',
      brightnessDelta: 15,
      brightnessFixed: 45,
      brightnessDarkOnly: true,
      composerFooterVis: { context: true, speed: true, quota: true },
      customThemes: [],
      activeCustomThemeId: '',
    };

    // Seed a legacy custom theme lacking brightness fields
    dom.window.localStorage.setItem(
      WALLPAPER_STORAGE_KEYS.customThemes,
      JSON.stringify([
        {
          id: 'ct-old-br',
          name: '旧夜间主题',
          theme: 'dark',
          palette: 'nebula-iris',
          listStyle: 'project',
          layout: 'mobile',
          glass: true,
          glassLevel: 'medium',
          wallpaper: 'wp-01',
          opacity: 66,
          blur: 0,
          radius: 18,
          surfaceAlpha: 46,
          projectGap: 6,
          composerFooter: { context: true, speed: true, quota: true },
        },
      ])
    );
    state.customThemes = readCustomThemes();

    const captureSnapshot = (extra = {}) => ({
      theme: state.themePref,
      palette: state.palettePref,
      listStyle: state.sidebarGroupBy,
      layout: state.layoutPref,
      glass: state.liquidGlassPref,
      glassLevel: state.liquidGlassLevel,
      wallpaper: state.wallpaperId,
      customUrl: '',
      opacity: state.wallpaperOpacity,
      blur: state.wallpaperBlurPx,
      radius: state.cardRadiusPx,
      surfaceAlpha: state.surfaceAlpha,
      projectGap: state.projectGapPx,
      brightnessMode: state.brightnessMode,
      brightnessDelta: state.brightnessDelta,
      brightnessFixed: state.brightnessFixed,
      brightnessDarkOnly: state.brightnessDarkOnly,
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
    const applyCustom = (id) => {
      ensureBackfilled();
      const pack = state.customThemes.find((t) => t.id === id);
      if (!pack) return;
      state.activeCustomThemeId = pack.id;
      writeActiveCustomThemeId(pack.id);
      state.themePref = pack.theme;
      state.palettePref = pack.palette;
      Object.assign(state, {
        brightnessMode: pack.brightnessMode,
        brightnessDelta: pack.brightnessDelta,
        brightnessFixed: pack.brightnessFixed,
        brightnessDarkOnly: pack.brightnessDarkOnly,
      });
      writeBrightnessPrefs(state);
      applyBrightnessPrefs(state, state.themePref);
    };

    const ctl = createMoreMenuController({
      state,
      getMenuEl: () => menuEl,
      renderMenu: renderMobileMoreMenu,
      formatPresetBadge: () => ({ label: 'SAFE' }),
      layoutButtonLabel: (v) => `视图: ${v}`,
      themeButtonLabel: (v) => `外观: ${v}`,
      writeThemePref: () => {},
      writePalettePref: () => {},
      writeLiquidGlassPref: () => {},
      onApplyCustomTheme: applyCustom,
      onSaveCustomTheme: (name) => {
        ensureBackfilled();
        const res = saveCustomTheme(captureSnapshot({ name }), state.customThemes);
        if (res.ok) {
          state.customThemes = res.list;
          state.activeCustomThemeId = res.theme.id;
          writeActiveCustomThemeId(res.theme.id);
        }
      },
      onOpenAppearanceSection: ensureBackfilled,
      onThemeConfigEdited: syncActiveCustom,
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

    // Without native bridge -> brightness UI must NOT appear
    ctl.render();
    menuEl.querySelector('[data-more-section="appearance"]').click();
    assert.equal(menuEl.querySelectorAll('[data-brightness-mode-opt]').length, 0);

    // Verify legacy theme was backfilled with live brightness values on opening Appearance
    const backfilledRaw = JSON.parse(dom.window.localStorage.getItem(WALLPAPER_STORAGE_KEYS.customThemes));
    assert.equal(backfilledRaw[0].brightnessMode, 'system');
    assert.equal(backfilledRaw[0].brightnessDelta, 15);
    assert.equal(backfilledRaw[0].brightnessFixed, 45);
    assert.equal(backfilledRaw[0].brightnessDarkOnly, true);

    // 3. Attach Android native bridge -> brightness controls appear and sync live!
    const nativeCalls = [];
    const systemBrightness = { systemPct: 12 };
    dom.window.__agyNative = {
      isNative: () => true,
      getAppVersion: () => '1.8.21',
      isKeepAliveEnabled: () => false,
      setAppTheme: () => {},
      setAppBrightness: (mode, delta, fixed, darkOnly, isDark) => {
        nativeCalls.push({ mode, delta, fixed, darkOnly, isDark });
      },
      getAppBrightness: () => JSON.stringify({ mode: state.brightnessMode, delta: state.brightnessDelta, fixed: state.brightnessFixed, darkOnly: state.brightnessDarkOnly, ...systemBrightness }),
    };

    ctl.render();
    assert.equal(menuEl.querySelectorAll('[data-brightness-mode-opt]').length, 3);
    assert.equal(menuEl.querySelector('[data-brightness-mode-opt="system"]')?.getAttribute('aria-checked'), 'true');

    // Activate custom theme ct-old-br, then edit brightness mode -> delta (+15% -> +25%) -> auto-saves into ct-old-br!
    menuEl.querySelector('.rc-tp-card[data-custom-theme="ct-old-br"]').click();
    assert.equal(state.activeCustomThemeId, 'ct-old-br');

    menuEl.querySelector('[data-brightness-mode-opt="delta"]').click();
    assert.equal(state.brightnessMode, 'delta');
    assert.deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 15, fixed: 45, darkOnly: true, isDark: true });
    assert.match(menuEl.textContent, /当前系统 12% → App 27%/);

    const deltaRange = menuEl.querySelector('input[type="range"][aria-label="相对系统亮度偏移"]');
    assert.ok(deltaRange);
    deltaRange.value = '25';
    deltaRange.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 25, fixed: 45, darkOnly: true, isDark: true });
    assert.match(menuEl.textContent, /当前系统 12% → App 37%/);
    deltaRange.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(readCustomThemes()[0].brightnessMode, 'delta');
    assert.equal(readCustomThemes()[0].brightnessDelta, 25);
    assert.match(formatCustomThemeDesc(readCustomThemes()[0]), /·亮\+25%/);

    // Quick settings can switch modes without leaving the appearance panel.
    systemBrightness.systemAutomatic = true;
    ctl.render();
    assert.match(menuEl.textContent, /自动亮度.*仅调整 App 画面亮度 \+25%/);
    assert.doesNotMatch(menuEl.textContent, /当前系统 12%/);
    systemBrightness.systemAutomatic = false;
    systemBrightness.systemPct = 40;
    ctl.render();
    assert.match(menuEl.textContent, /当前系统 40% → App 65%/);
    systemBrightness.systemPct = 50;
    ctl.render();
    assert.match(menuEl.textContent, /当前系统 50% → App 75%/);
    assert.equal(readCustomThemes()[0].brightnessDelta, 25);

    // Switch theme to light while darkOnly=true -> native receives isDark:false and UI shows paused hint
    menuEl.querySelector('.rc-theme-seg-btn[data-theme-opt="light"]').click();
    assert.deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 25, fixed: 45, darkOnly: true, isDark: false });
    assert.match(menuEl.textContent, /浅色已暂停/);

    // Toggle darkOnly off -> immediately active in light mode too & auto-saved
    menuEl.querySelector('[data-brightness-dark-only="true"]').click();
    assert.equal(state.brightnessDarkOnly, false);
    assert.deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 25, fixed: 45, darkOnly: false, isDark: false });
    assert.equal(readCustomThemes()[0].brightnessDarkOnly, false);

    // Save a second custom theme using fixed brightness 60%, then switch back & forth!
    menuEl.querySelector('[data-save-custom-theme-open="true"]').click();
    menuEl.querySelector('.rc-ct-input').value = '固定明亮主题';
    menuEl.querySelector('[data-save-custom-theme-confirm="true"]').click();
    menuEl.querySelector('[data-brightness-mode-opt="fixed"]').click();
    const fixedRange = menuEl.querySelector('input[type="range"][aria-label="固定屏幕亮度"]');
    assert.ok(fixedRange);
    fixedRange.value = '60';
    fixedRange.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.deepEqual(nativeCalls.at(-1), { mode: 'fixed', delta: 25, fixed: 60, darkOnly: false, isDark: false });

    const fixedTheme = readCustomThemes().find((t) => t.name === '固定明亮主题');
    assert.ok(fixedTheme);
    assert.equal(fixedTheme.brightnessMode, 'fixed');
    assert.equal(fixedTheme.brightnessFixed, 60);

    // Switch back to ct-old-br -> restores delta +25% & syncs native bridge!
    menuEl.querySelector('.rc-tp-card[data-custom-theme="ct-old-br"]').click();
    assert.equal(state.brightnessMode, 'delta');
    assert.equal(state.brightnessDelta, 25);
    assert.deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 25, fixed: 45, darkOnly: false, isDark: false });

    // Switch back to fixedTheme -> restores fixed 60% & syncs native bridge!
    menuEl.querySelector(`.rc-tp-card[data-custom-theme="${fixedTheme.id}"]`).click();
    assert.equal(state.brightnessMode, 'fixed');
    assert.equal(state.brightnessFixed, 60);
    assert.deepEqual(nativeCalls.at(-1), { mode: 'fixed', delta: 25, fixed: 60, darkOnly: false, isDark: false });

    // 4. Static Android contract checks
    const manifestXml = fs.readFileSync(path.join(REPO_ROOT, 'remote/android/app/src/main/AndroidManifest.xml'), 'utf8');
    const brKt = fs.readFileSync(path.join(REPO_ROOT, 'remote/android/app/src/main/java/com/agystudio/remote/BrightnessController.kt'), 'utf8');
    const nbKt = fs.readFileSync(path.join(REPO_ROOT, 'remote/android/app/src/main/java/com/agystudio/remote/NativeBridge.kt'), 'utf8');
    const mainKt = fs.readFileSync(path.join(REPO_ROOT, 'remote/android/app/src/main/java/com/agystudio/remote/MainActivity.kt'), 'utf8');
    assert.doesNotMatch(manifestXml, /WRITE_SETTINGS/, 'must NOT request dangerous WRITE_SETTINGS permission');
    assert.match(brKt, /BRIGHTNESS_OVERRIDE_NONE/);
    assert.match(brKt, /screen_brightness_float/);
    assert.match(brKt, /Settings\.System\.SCREEN_BRIGHTNESS_MODE,/);
    assert.match(brKt, /if \(system\.automatic\) return Target\(contentDelta = delta\)/);
    assert.match(mainKt, /agy:brightnesschange/);
    assert.match(brKt, /unregisterContentObserver/);
    assert.match(nbKt, /fun setAppBrightness\(/);
    assert.match(nbKt, /fun getAppBrightness\(/);
    assert.match(mainKt, /override fun onSetAppBrightness[\s\S]*?isTrustedServerOrigin\(\)/);
    assert.match(mainKt, /override fun onGetAppBrightness[\s\S]*?isTrustedServerOrigin\(\)/);
    assert.match(mainKt, /override fun onWindowFocusChanged/);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.CSS = prevCSS;
  }
});

test('Markdown blockquotes group consecutive lines, render quick-copy pill preserving SVG icon, and adapt to Liquid Glass CSS', async () => {
  const { renderSafeMarkdown } = await import('../remote/pwa/src/timeline-markdown.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const copied = [];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => {
          copied.push(txt);
        },
      },
    },
  });
  try {
    const md = [
      '可以直接发给中控：',
      '> 先提交工作区里 D-027 的改动（`tools/agent/review.py`）。',
      '> 然后新建一个任务：把 `review.levelMaxRounds` 加进面板。',
      '>',
      '> L1 级别，验证全绿后按 D-022 部署。',
      '',
      '>   ',
      '',
      '> 单行引用测试',
    ].join('\n');
    const root = renderSafeMarkdown(md);
    dom.window.document.getElementById('root').appendChild(root);

    const quotes = Array.from(root.querySelectorAll('.rc-md-quote'));
    assert.equal(quotes.length, 3, 'consecutive > lines must group into one quote block');

    // First multi-line quote has 2 paragraphs and 1 copy button with SVG icon + label
    const firstQuote = quotes[0];
    assert.equal(firstQuote.querySelectorAll('.rc-md-quote-body > p.rc-md-p').length, 2);
    assert.equal(firstQuote.querySelectorAll('code.rc-md-code').length, 2);
    const firstBtn = firstQuote.querySelector('button.rc-md-quote-copy');
    assert.ok(firstBtn, 'non-empty blockquote must render quick-copy button');
    assert.ok(firstBtn.querySelector('svg.rc-md-quote-copy-ico'), 'copy button must include SVG icon');
    assert.equal(firstBtn.querySelector('.rc-md-quote-copy-label')?.textContent, '复制');

    firstBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(copied.length, 1);
    assert.equal(
      copied[0],
      '先提交工作区里 D-027 的改动（`tools/agent/review.py`）。\n然后新建一个任务：把 `review.levelMaxRounds` 加进面板。\n\nL1 级别，验证全绿后按 D-022 部署。'
    );
    assert.equal(firstBtn.getAttribute('data-copied'), 'true');
    assert.equal(firstBtn.querySelector('.rc-md-quote-copy-label')?.textContent, '已复制');
    assert.ok(firstBtn.querySelector('svg.rc-md-quote-copy-ico'), 'SVG icon must stay intact during copied feedback');

    // Empty quote omits copy button
    assert.equal(quotes[1].querySelector('button.rc-md-quote-copy'), null);

    // Single-line quote has working copy button
    const singleBtn = quotes[2].querySelector('button.rc-md-quote-copy');
    assert.ok(singleBtn);
    singleBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(copied[1], '单行引用测试');

    // CSS theme, mobile, and Liquid Glass invariants
    const timelineCss = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/timeline.css'), 'utf8');
    const mobileCss = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/mobile-polish.css'), 'utf8');
    const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/liquid-glass.css'), 'utf8');
    assert.match(timelineCss, /\.rc-md-quote-copy\{/);
    assert.match(timelineCss, /&\[data-copied="true"\]/);
    assert.match(mobileCss, /\.rc-md-quote-copy\{min-height:26px/);
    assert.match(glassCss, /\.rc-md-quote\{background:color-mix\(in srgb,var\(--rc-fg\) 5%,transparent\)/);
    assert.match(glassCss, /\.rc-md-quote-copy\{background:var\(--g-bg\)/);
    const quoteGlassLines = glassCss.split(/\r?\n/).filter((l) => l.includes('.rc-md-quote')).join('\n');
    assert.equal(quoteGlassLines.includes('backdrop-filter'), false, 'scrolling blockquote must not use backdrop-filter');
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
  }
});

test('Markdown carousel & inline images render real <img> in Artifacts/FilePreview with retry, zoom preview, and back-to-doc return', async () => {
  const { renderSafeMarkdown } = await import('../remote/pwa/src/timeline-markdown.mjs');
  const { createInitialViewerState, createViewerController } = await import('../remote/pwa/src/viewer-drawer.mjs');
  const { clearInlineImageCache } = await import('../remote/pwa/src/file-transfer.mjs');
  clearInlineImageCache();

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><div id="viewer"></div></body></html>', { url: 'http://localhost/' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    // 1. Carousel + inline local/relative/data/external/svg markdown images
    const resolvedPaths = [];
    const previewCalls = [];
    let failOnce = true;
    const sampleDataImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const md = [
      '````carousel',
      '![#9 强化装备页面美化（Q-545FE2573B）](C:/Users/demo/.gemini/antigravity/brain/77441326/equip.jpg)',
      '<!-- slide -->',
      '![#6 寻宝三按钮等大对齐](C:/Users/demo/.gemini/antigravity/brain/77441326/hunt.jpg)',
      '<!-- slide -->',
      '![相对路径图](./sub/pic.webp)',
      '````',
      '',
      '![内联图](' + sampleDataImg + ')',
      '![外链图](https://example.com/pic.png)',
      '![矢量图](C:/Users/demo/icon.svg)',
    ].join('\n');

    const root = renderSafeMarkdown(md, {
      baseDir: 'C:\\repo\\docs',
      eagerImages: true,
      resolveImageUrl: async (fp) => {
        resolvedPaths.push(fp);
        if (fp.endsWith('hunt.jpg') && failOnce) {
          failOnce = false;
          throw new Error('ticket_expired');
        }
        return sampleDataImg;
      },
      onPreviewFile: (fp, label) => previewCalls.push({ fp, label }),
      onDownloadFile: () => {},
    });
    dom.window.document.getElementById('root').appendChild(root);
    await new Promise((r) => setTimeout(r, 25));

    const carousel = root.querySelector('.rc-md-carousel');
    assert.ok(carousel, '4-backtick carousel must render .rc-md-carousel');
    assert.equal(carousel.querySelectorAll('.rc-md-carousel-slide').length, 3);
    assert.equal(carousel.querySelector('.rc-md-carousel-count')?.textContent, '1 / 3');
    const navBtns = carousel.querySelectorAll('.rc-md-carousel-nav');
    assert.equal(navBtns[0].disabled, true);
    assert.equal(navBtns[1].disabled, false);

    // Click next slide -> updates counter & enables prev
    navBtns[1].click();
    assert.equal(carousel.querySelector('.rc-md-carousel-count')?.textContent, '2 / 3');
    assert.equal(navBtns[0].disabled, false);

    // Slide 1 loaded inline <img> & caption
    const slide1Fig = carousel.querySelectorAll('.rc-md-carousel-slide')[0].querySelector('.rc-md-img-figure');
    assert.equal(slide1Fig?.getAttribute('data-state'), 'loaded');
    assert.equal(slide1Fig?.querySelector('img.rc-md-img')?.getAttribute('src'), sampleDataImg);
    assert.equal(slide1Fig?.querySelector('.rc-md-img-cap-text')?.textContent, '#9 强化装备页面美化（Q-545FE2573B）');

    // Slide 2 failed once -> shows error + retry button -> retry succeeds
    const slide2Fig = carousel.querySelectorAll('.rc-md-carousel-slide')[1].querySelector('.rc-md-img-figure');
    assert.equal(slide2Fig?.getAttribute('data-state'), 'error');
    slide2Fig.querySelector('[data-act="retry"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(slide2Fig?.getAttribute('data-state'), 'loaded');

    // Slide 3 relative path resolved against baseDir
    assert.ok(resolvedPaths.includes('C:\\repo\\docs\\sub\\pic.webp'), 'relative image path must resolve against baseDir');

    // Click slide 1 stage opens full preview
    slide1Fig.querySelector('.rc-md-img-stage').click();
    assert.equal(previewCalls.length, 1);
    assert.equal(previewCalls[0].fp, 'C:/Users/demo/.gemini/antigravity/brain/77441326/equip.jpg');

    // External https:// stays preview pill & .svg never mounts inline <img> (CSP + safe-MIME discipline)
    const pills = Array.from(root.querySelectorAll('.rc-md-img-pill'));
    assert.equal(pills.length, 1, 'external http image must remain a preview pill under strict CSP');
    assert.equal(root.querySelectorAll('img.rc-md-img').length, 4, 'only 3 local slides + 1 data image mount inline <img>');

    // 2. ViewerController wires inline images in Artifacts tab + back-to-doc navigation
    const host = dom.window.document.getElementById('viewer');
    const state = {
      selectedId: '77441326-0fde-4a23-a9ce-53577acbbcff',
      hostAttached: true,
      wsStatus: 'connected',
      viewer: createInitialViewerState(),
      studioOverview: { projects: [] },
    };
    const ticketReqs = [];
    const wsMock = {
      async fetchArtifacts() {
        return { ok: true, artifacts: [{ name: 'ui_redesign.md', kind: 'doc', sizeBytes: 120 }] };
      },
      async readArtifact() {
        return {
          ok: true,
          name: 'ui_redesign.md',
          kind: 'doc',
          sizeBytes: 120,
          content: '````carousel\n![设计图1](C:/Users/demo/.gemini/antigravity/brain/77441326/a.jpg)\n<!-- slide -->\n![设计图2](C:/Users/demo/.gemini/antigravity/brain/77441326/b.jpg)\n````',
        };
      },
      async requestDownloadTicket(opts) {
        ticketReqs.push(opts);
        return { ok: true, url: sampleDataImg };
      },
    };
    const ctrl = createViewerController({
      state,
      getHostEl: () => host,
      getWsClient: () => wsMock,
      canSteer: () => true,
      onEnterModal: () => {},
      onLeaveModal: () => {},
      onInsertQuickReply: () => {},
    });
    await ctrl.openArtifacts(state.selectedId, 'ui_redesign.md');
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(host.querySelector('.rc-viewer-md .rc-md-carousel'), 'Artifacts drawer must render carousel');
    assert.ok(host.querySelector('.rc-viewer-md img.rc-md-img'), 'Artifacts drawer must render inline <img>');
    assert.ok(ticketReqs.some((r) => r.inline === true && r.filePath.endsWith('a.jpg')));

    // Tap inline image -> zooms into file preview with "‹ 返回文档" button -> click returns to Artifacts
    host.querySelector('.rc-viewer-md .rc-md-img-stage').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(state.viewer.tab, 'file');
    assert.equal(state.viewer.filePreview?.kind, 'image');
    const backBtn = host.querySelector('.rc-vf-back');
    assert.ok(backBtn, 'image preview opened from artifact must render ‹ 返回文档 button');
    backBtn.click();
    assert.equal(state.viewer.tab, 'artifacts');
    assert.ok(host.querySelector('.rc-viewer-md .rc-md-carousel'), 'returning from zoom restores artifact immediately');

    // CSS Liquid Glass & mobile checks
    const timelineCss = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/timeline.css'), 'utf8');
    const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/styles/liquid-glass.css'), 'utf8');
    assert.match(timelineCss, /\.rc-md-carousel-track\{[^}]*scroll-snap-type:x mandatory/);
    assert.match(glassCss, /\.rc-md-img-figure,\.rc-md-carousel-bar\{background:var\(--g-ls\)/);
  } finally {
    clearInlineImageCache();
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});
