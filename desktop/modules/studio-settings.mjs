/**
 * AGY Studio Unified Settings UI (Stacked L1 -> L2 -> L3 Drill-down):
 * 1. Left sidebar top-nav entry (#agy-studio-sidebar-entry) -> right drawer (#agy-maga-settings-drawer).
 * 2. Embedded pane inside Antigravity Settings (#ag-claude-ux-settings-nav / #ag-claude-ux-settings-panel).
 */
import {
  setChildren, iconChevronDown16, markOwn, setAttr, setLeafText, appendNode, bindEvent, dropAttr, elementById, findAll,
  findOne, hasAttr, nearest, newElement, pageElement, readAttr, stopEvent, unbindEvent, writeAttr, classSpan,
  ATTR_AGY_MAGA_SETTINGS_DOCK, ATTR_AGY_MAGA_SETTINGS_OPEN, ATTR_AGY_MOTION, ATTR_AGY_PERF, ATTR_AG_I18N_IGNORE,
  ATTR_ARIA_CURRENT, ATTR_ARIA_EXPANDED, ATTR_ARIA_LABEL, ATTR_MS_HOST, ATTR_NO_DRAG, ATTR_OPEN, ATTR_TESTID,
  ATTR_TONE, ATTR_VISIBLE,
  SEL_AUTOMATIONS_BUTTON, SEL_AUX_PANE_SPLIT, SEL_BUTTON_TOGGLE_AUX_SIDEBAR,
  SEL_BUTTON_TOGGLE_OVERVIEW_PANEL, SEL_SETTINGS_SIDEBAR, SEL_SIDEBAR_NAVIGATION_ITEMS,
} from '../core/dom.mjs';
import { getActiveRouteCid, isZhUi, asText, hasWindow, isCallable, isFiniteNumber, isString, readText } from '../core/env.mjs';
import { domSignature, h } from '../../studio/shared/dom-kit.mjs';
import {
  DRAWER_ID, NAV_WRAP_ID, PANEL_ID, ROOT_ID, SIDEBAR_ENTRY_ID, STUDIO_BRAND_NAME, buildDefaultPreviewSelectionMap,
  computeSettingsDrawerDock, computeSettingsDrawerTopInset,
} from './settings/constants.mjs';
import { createStudioSidebarEntry } from './settings/sidebar-entry.mjs';
import {
  bindSettingsRootEvents, clearSensitiveSettingsDrafts, loadAppearancePresetsIfNeeded,
  loadCodexStatusIfNeeded, loadGeminiConfigIfNeeded, loadGitWorkflowStatusIfNeeded, loadRemoteControlStatusIfNeeded,
  loadStudioVersionInfoIfNeeded, restoreGeminiApiKey, stopUpdateStatusPolling,
} from './settings/events.mjs';
import { createFxPreviewController } from './settings/preview.mjs';
import {
  applyToastAria, dismissSettingsPopovers, resolveSettingsScrollEl, restoreDrawerFocus,
  restoreSettingsScroll, setDrawerAccessibility,
} from './settings/ui-primitives.mjs';
import {
  SETTINGS_CATEGORIES, SETTINGS_VIEWS, buildBreadcrumbTrail, getViewMeta, getViewRequiredLoaders, resolveCanonicalView,
} from './settings/nav-registry.mjs';
import { renderSettingsHeader, renderSettingsRail, renderSettingsViewBody } from './settings/views.mjs';

export { resolveCanonicalView };

const ATTR_AG_CLAUDE_NAV_OPEN = 'data-ag-claude-nav-open';
const ATTR_AG_CLAUDE_SETTINGS_OPEN = 'data-ag-claude-settings-open';
const ATTR_AG_STATS_HIDDEN = 'data-ag-stats-hidden', ATTR_AG_STATS_LIST = 'data-ag-stats-list';
const ATTR_AG_STATS_PASSTHROUGH = 'data-ag-stats-passthrough';
const ATTR_AG_STATS_READY = 'data-ag-stats-ready', ATTR_AGY_MAGA_HOST = 'data-agy-maga-host';
const KEY_BG_SIDEBAR_SECONDARY = 'bg-sidebar-secondary';
const ATTR_DOCK = 'data-dock', ATTR_INSTANT = 'data-instant', PANEL_DURATION_FULL_MS = 500, PANEL_DURATION_REDUCED_MS = 160;
const SEL_BUTTON_SETTINGS_NAV_ITEM_APPEARANCE = 'button[data-testid="settings-nav-item-Appearance"]';
const SEL_BUTTON_SETTINGS_NAV_ITEM_NOT_SETTINGS_NAV_ITEM_STATS = 'button[data-testid^="settings-nav-item-"]:not([data-testid="settings-nav-item-Stats"])';
const SEL_SPLIT_ROOT_TRUE_SPLIT_ROOT = '[data-split-root="true"], [data-split-root]';
const CATEGORY_IDS = new Set(SETTINGS_CATEGORIES.map((cat) => cat.id));

export function createStudioSettingsRuntime({
  runtime, studioPrefs, appearance = null, mountEffortBar, mountOrchestratorSwitch, motionThemes, shadowCss = '',
  labelsByLang = null,
} = {}) {
  const nativeHost = runtime ? createSettingsHostModule(runtime) : null;
  if (runtime) runtime.settingsHost = nativeHost;
  let disposed = false, drawerEl = null, drawerOpen = false;
  let restoreOverviewOnClose = false, restoreRouteCid = '';
  let restoreTimer = 0, resizeRaf = 0, lastDrawerTopPx = -1, lastDrawerDockTopPx = -2;
  let dockRo = null, dockRoTarget = null;
  let lastRoutePath = typeof location === 'object' ? asText(location.pathname) : '';
  const mkHost = (initialView) => ({ stack: [{ view: initialView }], navDir: '', toastTimer: 0, toastVisible: false, toastText: '', toastTone: 'ok', lastFocus: null });
  const hosts = { drawer: mkHost('l1'), page: mkHost('chat') };
  const state = {
    reviewGuardrailsOpen: false, resetArmed: false, updateArmed: false, updateVersionInfo: null, updateCheck: null, updateJob: null, fxPreviewModel: 'Gemini 4 Neon', fxPreviewActiveModel: 'Gemini 4 Neon',
    fxPreviewSelectedByModel: buildDefaultPreviewSelectionMap(studioPrefs?.get?.()?.defaultTierByFamily),
    fxPreviewOrchOn: true, gitWorkflowStatus: null, gitWorkflowLoading: false, codexStatus: null, codexLoading: false,
    geminiConfig: null, geminiLoading: false, geminiBusy: false, geminiDraft: null, geminiNotice: '', geminiNoticeTone: 'ok',
    remoteStatus: null, remoteLoading: false, remotePairing: null, remoteDiagnostics: null, remoteDraft: null, remotePairRole: 'observe', remotePairTtl: 120,
  };

  const isZh = () => isZhUi();
  const L = (zh, en) => (isZh() ? zh : en);
  const getActiveCid = () => getActiveRouteCid();
  const getOvToggleBtn = () => pageElement(SEL_BUTTON_TOGGLE_OVERVIEW_PANEL);
  const getAuxToggleBtn = () => pageElement(SEL_BUTTON_TOGGLE_AUX_SIDEBAR);
  const isOverviewOpen = () => readAttr(getOvToggleBtn(), 'aria-pressed') === 'true';
  const isAuxOpen = () => readAttr(getAuxToggleBtn(), ATTR_ARIA_EXPANDED) === 'true';

  function dotColorSafe(name) {
    try { const c = isCallable(motionThemes) ? motionThemes().dotColorFor(name) : ''; return c || '#7c5ce6'; } catch { return '#7c5ce6'; }
  }

  function panelCloseDelayMs() {
    const root = document.documentElement;
    const ml = studioPrefs?.get?.()?.motionLevel || readAttr(root, ATTR_AGY_MOTION);
    if (ml === 'off' || readAttr(root, ATTR_AGY_PERF) === 'lite') return 0;
    try { if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return 0; } catch {}
    return ml === 'reduced' ? PANEL_DURATION_REDUCED_MS : PANEL_DURATION_FULL_MS;
  }

  function getActiveEmbeddedPanel() { const panel = elementById(PANEL_ID); return panel && !panel.hidden ? panel : null; }

  const getActiveMode = () => (drawerOpen && drawerEl ? 'drawer' : getActiveEmbeddedPanel() ? 'page' : null);
  const getHostEl = (mode) => (mode === 'drawer' ? (drawerOpen ? drawerEl : null) : getActiveEmbeddedPanel());
  const getActiveContainer = () => {
    const mode = getActiveMode(), el = mode ? getHostEl(mode) : null;
    return el?.querySelector?.(`#${ROOT_ID}`) ? el : null;
  };
  let mountedPageRoot = null;
  const disposeRootEl = (root) => {
    if (!root) return;
    root.__agyMsDispose?.();
    root.__agyMsDispose = null;
    root.remove?.();
    if (root === mountedPageRoot) mountedPageRoot = null;
  };
  const unmountHostRoot = (hostEl) => { disposeRootEl(hostEl?.querySelector?.(`#${ROOT_ID}`)); };
  const clearTransientCredentials = () => {
    clearSensitiveSettingsDrafts(state, mountedPageRoot);
    if (drawerEl) clearSensitiveSettingsDrafts(null, drawerEl);
  };
  const disposeStalePageRoot = (activePanel = null) => {
    if (!mountedPageRoot) return false;
    if (activePanel && activePanel.contains(mountedPageRoot) && mountedPageRoot.isConnected) return false;
    clearTransientCredentials();
    disposeRootEl(mountedPageRoot);
    return true;
  };
  const dialogLabel = () => L('AGY Studio 设置', 'AGY Studio Settings');
  const fxController = createFxPreviewController({
    shadowCss, labelsByLang, mountEffortBar, mountOrchestratorSwitch, state, L, isZh, dotColorSafe, getActiveContainer,
  });

  function currentView(mode = getActiveMode() || 'drawer') {
    const s = hosts[mode].stack;
    const raw = s[s.length - 1];
    const fallback = mode === 'page' ? 'chat' : 'l1';
    const canonical = resolveCanonicalView(raw?.view, fallback);
    const resolved = mode === 'page' && canonical === 'l1' ? 'chat' : canonical;
    if (!raw) return { view: fallback };
    return resolved === raw.view ? raw : { ...raw, view: resolved };
  }

  function selectCategory(catId, mode = getActiveMode() || 'page') {
    const fallback = mode === 'page' ? 'chat' : 'l1';
    let canonical = resolveCanonicalView(catId, fallback);
    if (mode === 'page' && canonical === 'l1') canonical = 'chat';
    const host = hosts[mode];
    const prev = currentView(mode).view;
    if (prev !== canonical && (prev === 'models-codex' || prev === 'remote')) clearTransientCredentials();
    host.stack = [{ view: canonical }];
    host.navDir = '';
    state.resetArmed = state.updateArmed = false;
    renderHost(mode, false);
  }

  function pushView(view, meta = null, mode = getActiveMode() || 'drawer') {
    const fallback = mode === 'page' ? 'chat' : 'l1';
    let canonical = resolveCanonicalView(view, fallback);
    if (mode === 'page' && canonical === 'l1') canonical = 'chat';
    const metaEntry = SETTINGS_VIEWS?.[canonical] || null;
    if (mode === 'page' && (!metaEntry || metaEntry.level <= 2)) {
      selectCategory(canonical, mode);
      return;
    }
    const host = hosts[mode];
    const prev = currentView(mode).view;
    if (prev !== canonical && (prev === 'models-codex' || prev === 'remote')) clearTransientCredentials();
    host.navDir = 'forward';
    state.resetArmed = state.updateArmed = false;
    const entry = meta ? { view: canonical, meta } : { view: canonical };
    if (mode === 'page' && metaEntry?.level === 3 && metaEntry.parent && host.stack[0]?.view !== metaEntry.parent) {
      host.stack = [{ view: metaEntry.parent }, entry];
    } else {
      host.stack.push(entry);
    }
    renderHost(mode, false);
  }

  function popView(mode = getActiveMode() || 'drawer') {
    const host = hosts[mode];
    if (host.stack.length <= 1) return false;
    const prev = currentView(mode).view;
    host.navDir = 'back';
    state.resetArmed = state.updateArmed = false;
    const popped = host.stack.pop();
    const poppedView = resolveCanonicalView(popped?.view, mode === 'page' ? 'chat' : 'l1');
    if (prev === 'models-codex' || prev === 'remote' || poppedView === 'models-codex' || poppedView === 'remote') clearTransientCredentials();
    renderHost(mode, false);
    return true;
  }

  function flashToast(msgZh, msgEn, tone = 'ok', mode = getActiveMode() || 'drawer') {
    const host = hosts[mode];
    host.toastText = L(msgZh, msgEn);
    host.toastTone = tone;
    host.toastVisible = true;
    const toastEl = findOne(getHostEl(mode), '.agy-ms-toast');
    if (toastEl) {
      applyToastAria(toastEl);
      toastEl.textContent = host.toastText;
      writeAttr(toastEl, ATTR_TONE, tone);
      writeAttr(toastEl, ATTR_VISIBLE, '1');
    }
    if (host.toastTimer) clearTimeout(host.toastTimer);
    host.toastTimer = setTimeout(() => {
      host.toastTimer = 0;
      host.toastVisible = false;
      writeAttr(findOne(getHostEl(mode), '.agy-ms-toast'), ATTR_VISIBLE, '0');
    }, 1500);
  }

  /* ---- Drawer Lifecycle ---- */

  function ensureDrawerEl() {
    if (drawerEl && drawerEl.isConnected) return drawerEl;
    drawerEl = elementById(DRAWER_ID);
    if (!drawerEl) {
      drawerEl = newElement('aside', { id: DRAWER_ID });
      markOwn(drawerEl);
      writeAttr(drawerEl, 'role', 'dialog');
      writeAttr(drawerEl, 'aria-modal', 'false');
      writeAttr(drawerEl, ATTR_AG_I18N_IGNORE, '1');
      writeAttr(drawerEl, ATTR_NO_DRAG, '');
      setDrawerAccessibility(drawerEl, !drawerOpen, dialogLabel());
      lastDrawerTopPx = -1;
      lastDrawerDockTopPx = -2;
      appendNode(document.body, drawerEl);
    } else { markOwn(drawerEl); setDrawerAccessibility(drawerEl, !drawerOpen, dialogLabel()); }
    return drawerEl;
  }

  const sidebarEntry = createStudioSidebarEntry({
    isDrawerOpen: () => drawerOpen,
    toggleDrawer: () => { if (drawerOpen) closeDrawer({ restore: true }); else openDrawer(); },
    getLabel: () => STUDIO_BRAND_NAME,
    getAriaLabel: dialogLabel,
  });

  function updateTriggerState() {
    sidebarEntry.syncState();
  }

  function applyDrawerTopInset(el, topPx) {
    if (!el || !isFiniteNumber(topPx) || topPx === lastDrawerTopPx) return;
    lastDrawerTopPx = topPx;
    el.style?.setProperty?.('--agy-drawer-top', `${topPx}px`);
  }

  const S_OPEN = ATTR_AGY_MAGA_SETTINGS_OPEN, S_DOCK = ATTR_AGY_MAGA_SETTINGS_DOCK;
  const hasOpen = (e) => Boolean(hasAttr(e, S_OPEN));
  const syncOpen = (on) => {
    const b = document.body, d = document.documentElement;
    on ? writeAttr(b, S_OPEN, '1') : dropAttr(b, S_OPEN);
    if (hasOpen(d)) dropAttr(d, S_OPEN);
  };
  const applyDrawerDockStyle = (el, layout) => {
    if (!el || !layout) return;
    layout.dock ? writeAttr(el, ATTR_DOCK, '1') : dropAttr(el, ATTR_DOCK);
    if (layout.dockTopPx === lastDrawerDockTopPx) return;
    lastDrawerDockTopPx = layout.dockTopPx;
    if (layout.dockTopPx >= 0) el.style?.setProperty?.('--agy-drawer-dock-top', `${layout.dockTopPx}px`);
    else el.style?.removeProperty?.('--agy-drawer-dock-top');
  };
  const syncDock = (on, layout = null) => {
    if (!on) { dropAttr(document.body, S_DOCK); return; }
    const next = layout || computeSettingsDrawerDock();
    next.dock ? writeAttr(document.body, S_DOCK, '1') : dropAttr(document.body, S_DOCK);
    applyDrawerDockStyle(drawerEl, next);
  };
  const stopDockResizeObserver = () => { if (dockRo) { try { dockRo.disconnect(); } catch {} dockRo = null; } dockRoTarget = null; };
  const ensureDockResizeObserver = () => {
    if (disposed || !drawerOpen || typeof ResizeObserver !== 'function') { stopDockResizeObserver(); return; }
    const target = pageElement(SEL_AUX_PANE_SPLIT) || pageElement('[data-main-content-body]')?.parentElement || null;
    if (!target) { stopDockResizeObserver(); return; }
    if (dockRo && dockRoTarget === target) return;
    stopDockResizeObserver();
    try { dockRo = new ResizeObserver(onWinResize); dockRo.observe(target); dockRoTarget = target; } catch { stopDockResizeObserver(); }
  };
  const clrRaf = () => { if (resizeRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(resizeRaf); resizeRaf = 0; } };
  function openDrawer(initialView = null) {
    if (disposed) return;
    const resolvedInit = isString(initialView) && initialView ? resolveCanonicalView(initialView, 'l1') : 'l1';
    const targetView = resolvedInit && resolvedInit !== 'l1' ? resolvedInit : '';
    if (drawerOpen) {
      if (targetView) {
        hosts.drawer.stack = [{ view: 'l1' }, { view: targetView }];
        hosts.drawer.navDir = 'forward';
        if (drawerEl) renderInto(drawerEl, 'drawer', false);
      }
      return;
    }
    const ovBtn = getOvToggleBtn(), auxBtn = getAuxToggleBtn();
    const topInset = computeSettingsDrawerTopInset(ovBtn, auxBtn);
    const dockLayout = computeSettingsDrawerDock();
    const prevActive = document.activeElement;
    hosts.drawer.lastFocus = isCallable(prevActive?.focus) && !drawerEl?.contains?.(prevActive) ? prevActive : null;
    dismissSettingsPopovers(DRAWER_ID);
    if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = 0; }
    clrRaf();
    restoreOverviewOnClose = isOverviewOpen();
    restoreRouteCid = getActiveCid();
    syncOpen(true);
    if (isAuxOpen()) { try { auxBtn?.click?.(); } catch {} }
    if (restoreOverviewOnClose) { try { ovBtn?.click?.(); } catch {} }
    drawerOpen = true;
    hosts.drawer.stack = targetView ? [{ view: 'l1' }, { view: targetView }] : [{ view: 'l1' }];
    hosts.drawer.navDir = '';
    state.reviewGuardrailsOpen = state.resetArmed = state.updateArmed = false;
    disposeStalePageRoot(null);
    clearTransientCredentials();
    unmountHostRoot(elementById(PANEL_ID));
    const el = ensureDrawerEl();
    dropAttr(el, ATTR_INSTANT);
    setDrawerAccessibility(el, false, dialogLabel());
    applyDrawerTopInset(el, topInset);
    applyDrawerDockStyle(el, dockLayout);
    renderInto(el, 'drawer', false);
    if (panelCloseDelayMs() > 0 && !hasAttr(el, ATTR_OPEN)) {
      // Commit closed off-edge starting geometry so drawer transform and main-card push start on the exact same frame.
      void el.offsetWidth;
    }
    syncDock(true, dockLayout);
    ensureDockResizeObserver();
    writeAttr(el, ATTR_OPEN, '1');
    updateTriggerState();
  }

  function closeDrawer({ restore = true, immediate = false } = {}) {
    if (!drawerOpen && !hasOpen(document.body) && !hasOpen(document.documentElement)) return;
    const shouldRestore = restore && restoreOverviewOnClose && restoreRouteCid && restoreRouteCid === getActiveCid();
    const targetCid = restoreRouteCid;
    drawerOpen = false;
    restoreOverviewOnClose = false;
    restoreRouteCid = '';
    state.resetArmed = state.updateArmed = false;
    clearTransientCredentials();
    restoreDrawerFocus(drawerEl, hosts.drawer.lastFocus, SIDEBAR_ENTRY_ID);
    hosts.drawer.lastFocus = null;
    updateTriggerState();
    fxController.disposeFxPreview();
    clrRaf();
    stopDockResizeObserver();
    syncDock(false);
    if (drawerEl) {
      if (immediate) writeAttr(drawerEl, ATTR_INSTANT, '1');
      dropAttr(drawerEl, ATTR_OPEN);
      setDrawerAccessibility(drawerEl, true, dialogLabel());
    }
    if (shouldRestore && targetCid === getActiveCid() && !isAuxOpen() && !isOverviewOpen()) {
      const ovBtn = getOvToggleBtn();
      if (ovBtn && !ovBtn.disabled) { try { ovBtn.click(); } catch {} }
    }

    const finish = () => {
      restoreTimer = 0;
      if (disposed || drawerOpen) return;
      unmountHostRoot(drawerEl);
      if (drawerEl) dropAttr(drawerEl, ATTR_DOCK);
      syncOpen(false);
      const panel = getActiveEmbeddedPanel();
      if (panel) renderInto(panel, 'page', true);
    };
    if (restoreTimer) clearTimeout(restoreTimer);
    const delayMs = immediate ? 0 : panelCloseDelayMs();
    if (delayMs <= 0) finish(); else restoreTimer = setTimeout(finish, delayMs);
  }

  function renderHost(mode, preserveScroll = true) {
    if (disposed || getActiveMode() !== mode) return;
    const el = getHostEl(mode);
    if (el) renderInto(el, mode, preserveScroll);
  }

  function renderActiveHost(preserveScroll = true) { const mode = getActiveMode(); if (mode) renderHost(mode, preserveScroll); }
  function refreshIfOpen() { if (disposed) return false; const mode = getActiveMode(); if (!mode) return false; renderHost(mode, true); return true; }

  function renderInto(hostEl, mode, preserveScroll = true) {
    if (!hostEl || disposed) return;
    const otherHost = mode === 'drawer' ? elementById(PANEL_ID) : drawerEl || elementById(DRAWER_ID);
    if (otherHost && otherHost !== hostEl) unmountHostRoot(otherHost);
    if (mode === 'page') disposeStalePageRoot(hostEl);
    let root = findOne(hostEl, `#${ROOT_ID}`);
    if (!root) {
      root = newElement('div', { id: ROOT_ID });
      markOwn(root);
      writeAttr(root, 'data-ms-root', '1');
      writeAttr(root, ATTR_MS_HOST, mode);
      writeAttr(root, ATTR_AG_I18N_IGNORE, '1');
      if (mode === 'drawer') hostEl.replaceChildren(root);
      else { setAttr(hostEl, ATTR_AGY_MAGA_HOST, '1'); appendNode(hostEl, root); }
      bindRootEvents(root, mode);
    } else {
      markOwn(root);
      setAttr(root, 'data-ms-root', '1');
      setAttr(root, ATTR_MS_HOST, mode);
      if (mode === 'page') setAttr(hostEl, ATTR_AGY_MAGA_HOST, '1');
    }
    if (mode === 'page') mountedPageRoot = root;
    if (mode === 'drawer') setAttr(hostEl, ATTR_ARIA_LABEL, dialogLabel());
    const prevScrollEl = preserveScroll ? resolveSettingsScrollEl(hostEl, root, mode) : null;
    const prevScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;
    const nextRootClass = mode === 'drawer' ? 'is-drawer' : 'is-page';
    if (root.className !== nextRootClass) root.className = nextRootClass;
    const host = hosts[mode];
    const p = studioPrefs.get(), base = studioPrefs.getBaseState(), catalog = studioPrefs.getModelCatalog();
    const cur = currentView(mode);
    const onLoaded = () => renderActiveHost(true);
    const loaders = getViewRequiredLoaders(cur.view);
    if (loaders.has('git')) loadGitWorkflowStatusIfNeeded(state, cur.view, onLoaded);
    if (loaders.has('remote')) loadRemoteControlStatusIfNeeded(state, cur.view === 'l1' ? 'l1' : 'remote', onLoaded);
    if (loaders.has('update')) loadStudioVersionInfoIfNeeded(state, 'l1', onLoaded);
    if (loaders.has('codex')) loadCodexStatusIfNeeded(state, cur.view, onLoaded);
    if (loaders.has('gemini')) loadGeminiConfigIfNeeded(state, cur.view, onLoaded);
    if (loaders.has('appearance')) loadAppearancePresetsIfNeeded(state, cur.view, appearance, onLoaded);
    const baseMeta = getViewMeta(cur.view, L);
    const meta = { title: cur.meta?.title || baseMeta.title, parent: buildBreadcrumbTrail(host.stack, L) };
    const doc = root.ownerDocument;
    const viewCtx = { studioPrefs, appearance, state, L, renderCapsulePreview: fxController.renderCapsulePreview, doc };
    const wantsFx = cur.view === 'models' && p.modelEffortPicker !== false && p.showEffortBar !== false;
    const bodyContent = renderSettingsViewBody(cur.view, { p, base, catalog, state, viewCtx });
    const headerEl = renderSettingsHeader(meta, {
      canBack: host.stack.length > 1, mode, toastText: host.toastText, toastTone: host.toastTone, toastVisible: host.toastVisible, L, doc,
    });
    applyToastAria(findOne(headerEl, '.agy-ms-toast'));
    const dir = host.navDir;
    host.navDir = '';
    const bodyEl = h('div', { doc, className: 'agy-ms-body', 'data-nav-dir': dir || null }, bodyContent);
    const curMetaEntry = SETTINGS_VIEWS?.[cur.view];
    const activeCategoryId = curMetaEntry?.level === 3 && curMetaEntry?.parent
      ? curMetaEntry.parent
      : CATEGORY_IDS.has(cur.view) ? cur.view : (host.stack[0]?.view || 'chat');
    const shellEl = mode === 'page'
      ? h('div', { doc, className: 'agy-ms-shell is-rail' },
          renderSettingsRail({ activeCategoryId, L, doc }),
          h('div', { doc, className: 'agy-ms-main' }, headerEl, bodyEl))
      : h('div', { doc, className: 'agy-ms-shell is-stack' }, headerEl, bodyEl);
    const nextSig = domSignature(shellEl);
    if (!dir && root.__agyLastSig === nextSig && findOne(root, '.agy-ms-body') && (!wantsFx || findOne(root, '.agy-ms-prev-fx-host [data-agy-fx-preview]'))) {
      return;
    }
    fxController.detachBeforeRebuild(wantsFx);
    root.__agyLastSig = nextSig;
    root.replaceChildren(shellEl);
    if (cur.view === 'chat') restoreGeminiApiKey(root, state);
    if (wantsFx) fxController.mountFxPreviewInto(root, '.agy-ms-prev-fx-host');
    restoreSettingsScroll(hostEl, bodyEl, prevScrollEl, prevScrollTop, mode, preserveScroll);
  }

  /* ---- Root Event Delegation ---- */

  function bindRootEvents(root, mode) {
    bindSettingsRootEvents(root, {
      studioPrefs, appearance, state, closeDrawer, pushView: (view, meta = null) => pushView(view, meta, mode),
      popView: () => popView(mode), selectCategory: (catId) => selectCategory(catId, mode),
      openMcpServers: () => {
        if (drawerOpen) closeDrawer({ restore: false, immediate: true });
        if (isCallable(runtime?.customizations?.openCustomizationsCategory)) runtime.customizations.openCustomizationsCategory('mcp');
        else pageElement('[data-testid="plugins-button"], a[href^="/customizations"]')?.click?.();
      },
      renderActiveHost: (preserve = true) => renderActiveHost(preserve),
      flashToast: (zh, en, tone = 'ok') => flashToast(zh, en, tone, mode),
    });
  }

  /* ---- Host Mounting & Native Event Integration ---- */

  function syncNativeSettingsHost() {
    const navWrap = elementById(NAV_WRAP_ID), navBtn = findOne(navWrap, 'button');
    if (navBtn) {
      const span = findOne(navBtn, 'span');
      if (span) setLeafText(span, STUDIO_BRAND_NAME);
      setAttr(navBtn, ATTR_ARIA_LABEL, L('AGY Studio 设置', 'AGY Studio Settings'));
      if (!navBtn.__agyMagaBound) {
        navBtn.__agyMagaBound = true;
        bindEvent(navBtn, 'click', () => {
          if (drawerOpen) closeDrawer({ restore: false, immediate: true });
          requestAnimationFrame(() => syncNativeSettingsHost());
        });
      }
    }
    if (drawerOpen) return;
    const panel = getActiveEmbeddedPanel();
    disposeStalePageRoot(panel);
    if (panel) { renderInto(panel, 'page', true); } else {
      const rawPanel = elementById(PANEL_ID);
      if (rawPanel?.querySelector?.(`#${ROOT_ID}`)) { clearTransientCredentials(); unmountHostRoot(rawPanel); }
    }
  }

  const onDocKeyDown = (e) => {
    if (e.key !== 'Escape') return;
    if (drawerOpen) {
      stopEvent(e);
      if (!popView('drawer')) closeDrawer({ restore: true });
      return;
    }
    const panel = getActiveEmbeddedPanel();
    if (panel && hosts.page.stack.length > 1) {
      const activeEl = document.activeElement;
      const inPage = panel.contains(e.target) || (activeEl && panel.contains(activeEl)) || !activeEl || activeEl === document.body;
      if (inPage) { stopEvent(e); popView('page'); }
    }
  };

  const onDocClickCapture = (e) => {
    if (!drawerOpen) return;
    if (drawerEl?.contains(e.target)) return;
    if (e.target?.closest?.(`#${SIDEBAR_ENTRY_ID}`)) return;
    const toggleHit = nearest(e.target, 'button[data-testid="toggle-overview-panel"], button[data-testid="toggle-aux-sidebar"]');
    if (toggleHit) { closeDrawer({ restore: false }); }
  };

  const onWinResize = () => {
    if (disposed || !drawerOpen) return;
    if (typeof requestAnimationFrame !== 'function') {
      if (drawerEl) applyDrawerTopInset(drawerEl, computeSettingsDrawerTopInset(getOvToggleBtn(), getAuxToggleBtn()));
      syncDock(true, computeSettingsDrawerDock());
      return;
    }
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if (disposed || !drawerOpen) return;
      if (drawerEl) applyDrawerTopInset(drawerEl, computeSettingsDrawerTopInset(getOvToggleBtn(), getAuxToggleBtn()));
      syncDock(true, computeSettingsDrawerDock());
    });
  };
  if (hasWindow() && isCallable(window.addEventListener)) {
    bindEvent(window, 'resize', onWinResize);
  }
  bindEvent(document, 'keydown', onDocKeyDown, true);
  bindEvent(document, 'click', onDocClickCapture, true);
  const offPrefsSub = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    updateTriggerState();
    renderActiveHost(true);
  });

  function read(snapshot = null) {
    if (disposed) return null;
    const curPath = snapshot ? snapshot.pathname : asText(location.pathname);
    const hasSidebarNav = Boolean(pageElement(SEL_SIDEBAR_NAVIGATION_ITEMS) || pageElement(SEL_AUTOMATIONS_BUTTON));
    const navWrap = elementById(NAV_WRAP_ID), activePanel = getActiveEmbeddedPanel();
    const stalePanelRoot = Boolean(mountedPageRoot && (!activePanel || !activePanel.contains(mountedPageRoot) || !mountedPageRoot.isConnected)) || (!activePanel && Boolean(elementById(PANEL_ID)?.querySelector?.(`#${ROOT_ID}`)));
    const drawerTopPx = drawerOpen && drawerEl ? computeSettingsDrawerTopInset(getOvToggleBtn(), getAuxToggleBtn()) : -1;
    const dockLayout = drawerOpen ? computeSettingsDrawerDock() : null;
    return { curPath, hasSidebarNav, navWrap, activePanel, stalePanelRoot, drawerTopPx, dockLayout };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    if (plan.curPath !== lastRoutePath) { lastRoutePath = plan.curPath; if (drawerOpen) closeDrawer({ restore: false, immediate: true }); }
    if (drawerOpen && drawerEl && plan.drawerTopPx >= 0) applyDrawerTopInset(drawerEl, plan.drawerTopPx);
    if (drawerOpen && plan.dockLayout) { syncDock(true, plan.dockLayout); ensureDockResizeObserver(); }
    if (plan.hasSidebarNav) sidebarEntry.sync();
    nativeHost?.reconcileSettingsPanel();
    if (nativeHost?.getSidebarRef() || plan.navWrap || plan.activePanel || plan.stalePanelRoot) syncNativeSettingsHost();
  }

  function sync() { if (disposed) return; write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offPrefsSub?.();
    fxController.disposeFxPreview();
    if (restoreTimer) clearTimeout(restoreTimer);
    clrRaf();
    lastDrawerTopPx = -1;
    lastDrawerDockTopPx = -2;
    if (hosts.drawer.toastTimer) clearTimeout(hosts.drawer.toastTimer);
    if (hosts.page.toastTimer) clearTimeout(hosts.page.toastTimer);
    clearTransientCredentials();
    stopUpdateStatusPolling(state);
    if (hasWindow() && isCallable(window.removeEventListener)) {
      unbindEvent(window, 'resize', onWinResize);
    }
    unbindEvent(document, 'keydown', onDocKeyDown, true);
    unbindEvent(document, 'click', onDocClickCapture, true);
    stopDockResizeObserver();
    syncDock(false);
    syncOpen(false);
    sidebarEntry.dispose();
    const drawer = drawerEl || elementById(DRAWER_ID);
    drawer?.querySelector?.(`#${ROOT_ID}`)?.__agyMsDispose?.();
    drawer?.__agyMsDispose?.();
    drawer?.remove();
    const panel = elementById(PANEL_ID);
    disposeRootEl(mountedPageRoot);
    if (panel) { dropAttr(panel, ATTR_AGY_MAGA_HOST); unmountHostRoot(panel); panel.__agyMsDispose?.(); }
    nativeHost?.detachSettingsPanel();
  }

  const api = {
    topics: ['settings', 'sidebar', 'overview', 'route', 'prefs'], openDrawer, closeDrawer, pushView, popView, selectCategory, refreshIfOpen, read, write, sync, dispose, isDrawerOpen: () => drawerOpen, isOpen: () => drawerOpen,
  };
  return api;
}

export function createSettingsHostModule(rt) {
  const { FEAT, L, state: rtState, setLeafText } = rt;
  let settingsSidebarRef = null, settingsRightRef = null, settingsNavWrap = null;
  let settingsNavBtn = null, settingsPanelEl = null, settingsStatsOpen = false;
  let settingsStatsProjOpen = false, settingsStatsUnlinkedOpen = false, settingsStatsBtnWrap = null;

  function cleanupSettingsStatsGroup(sb) {
    if (settingsStatsBtnWrap && settingsStatsBtnWrap.parentNode) settingsStatsBtnWrap.remove();
    settingsStatsBtnWrap = null;
    const root = sb || null;
    if (!root) return;
    dropAttr(root, ATTR_AG_STATS_READY);
    findAll(root, '.ag-settings-subhdr-chev').forEach((el) => el.remove());
    findAll(root,
        '[data-ag-stats-hidden], [data-ag-stats-subhdr], [data-ag-stats-list], [data-ag-stats-open], [data-ag-stats-active], [data-ag-stats-passthrough]'
      )
      .forEach((el) => {
        if (el.__agStatsHandlers) {
          unbindEvent(el, 'click', el.__agStatsHandlers.onClick);
          unbindEvent(el, 'keydown', el.__agStatsHandlers.onKeyDown);
          delete el.__agStatsHandlers;
        }
        delete el.__agStatsBound;
        dropAttr(el, ATTR_AG_STATS_HIDDEN);
        dropAttr(el, 'data-ag-stats-subhdr');
        dropAttr(el, ATTR_AG_STATS_LIST);
        dropAttr(el, 'data-ag-stats-open');
        dropAttr(el, 'data-ag-stats-active');
        dropAttr(el, ATTR_AG_STATS_PASSTHROUGH);
        dropAttr(el, 'role');
        dropAttr(el, 'tabindex');
        dropAttr(el, ATTR_ARIA_EXPANDED);
      });
  }

  function syncSettingsStatsGroup(sb) {
    const sidebar = sb || settingsSidebarRef || pageElement(SEL_SETTINGS_SIDEBAR);
    if (!sidebar || rtState.disposed) return;
    let projHdr = null, projList = null, unlinkedHdr = null;
    let unlinkedList = null;
    for (const h2 of findAll(sidebar, 'h2')) {
      const txt = (h2.textContent || '').trim(), wrap = h2.parentElement;
      if (!wrap || wrap === sidebar) continue;
      if (!projHdr && /^(Projects|项目)$/i.test(txt)) {
        dropAttr(wrap, ATTR_AG_STATS_PASSTHROUGH);
        projHdr = wrap;
        const next = wrap.nextElementSibling;
        if (next && !findOne(next, 'h2')) { dropAttr(next, ATTR_AG_STATS_PASSTHROUGH); projList = next; }
      } else if (!unlinkedHdr && /^(Not in Project|Outside of Project|未关联项目)$/i.test(txt)) {
        dropAttr(wrap, ATTR_AG_STATS_PASSTHROUGH);
        unlinkedHdr = wrap;
        const next = wrap.nextElementSibling;
        if (next && !findOne(next, 'h2')) { dropAttr(next, ATTR_AG_STATS_PASSTHROUGH); unlinkedList = next; }
      } else {
        writeAttr(wrap, ATTR_AG_STATS_PASSTHROUGH, '1');
        const next = wrap.nextElementSibling;
        if (next && !findOne(next, 'h2')) writeAttr(next, ATTR_AG_STATS_PASSTHROUGH, '1');
      }
    }
    const firstAnchor = projHdr || unlinkedHdr;
    if (!firstAnchor || !firstAnchor.parentElement) { cleanupSettingsStatsGroup(sidebar); return; }
    if (readAttr(sidebar, ATTR_AG_STATS_READY) !== '1') { writeAttr(sidebar, ATTR_AG_STATS_READY, '1'); }
    const nativeNavBtn =
      findOne(sidebar, 'button[data-testid="settings-nav-item-Browser"]') ||
      findOne(sidebar, SEL_BUTTON_SETTINGS_NAV_ITEM_APPEARANCE) ||
      findOne(sidebar, SEL_BUTTON_SETTINGS_NAV_ITEM_NOT_SETTINGS_NAV_ITEM_STATS);
    const navWrapCls = (nativeNavBtn?.parentElement?.className) || 'relative group/nav-item mx-2';
    const navBtnCls = nativeNavBtn
      ? (nativeNavBtn.className || '').replace(/\bbg-sidebar-secondary\b/g, 'hover:bg-sidebar-muted')
      : '';
    if (!settingsStatsBtnWrap || !settingsStatsBtnWrap.isConnected || settingsStatsBtnWrap.parentElement !== firstAnchor.parentElement) {
      if (settingsStatsBtnWrap && settingsStatsBtnWrap.parentNode) settingsStatsBtnWrap.remove();
      const wrap = newElement('div', { id: 'ag-settings-stats-wrap', [ATTR_AG_I18N_IGNORE]: '1' });
      wrap.className = navWrapCls;
      const toggleBtn = h(
        'button',
        {
          type: 'button', id: 'ag-settings-stats-toggle', 'data-testid': 'settings-nav-item-Stats',
          className: `${navBtnCls} ag-settings-stats-toggle`,
          'aria-expanded': settingsStatsOpen ? 'true' : 'false',
        },
        classSpan(h, 'transition-colors select-none truncate flex-1 ag-settings-stats-lbl', null, L('统计', 'Stats')),
        h('span', { className: 'ag-settings-stats-chev', 'aria-hidden': 'true' }, iconChevronDown16(13, '1.5'))
      );
      bindEvent(toggleBtn, 'click', (e) => {
        stopEvent(e);
        settingsStatsOpen = !settingsStatsOpen;
        syncSettingsStatsGroup(sidebar);
      });
      setChildren(wrap, toggleBtn);
      firstAnchor.insertAdjacentElement('beforebegin', wrap);
      settingsStatsBtnWrap = wrap;
    }
    const claudePaneOpen = hasAttr(sidebar, ATTR_AG_CLAUDE_NAV_OPEN);
    const projHasActive = !claudePaneOpen && Boolean(projList && findOne(projList, '.bg-sidebar-secondary'));
    const unlinkedHasActive = !claudePaneOpen && Boolean(unlinkedList && findOne(unlinkedList, '.bg-sidebar-secondary'));
    const statsToggle = findOne(settingsStatsBtnWrap, '#ag-settings-stats-toggle');
    if (statsToggle) {
      writeAttr(statsToggle, ATTR_ARIA_EXPANDED, settingsStatsOpen ? 'true' : 'false');
      writeAttr(statsToggle, ATTR_OPEN, settingsStatsOpen ? 'true' : 'false');
      statsToggle.classList.toggle(KEY_BG_SIDEBAR_SECONDARY, !settingsStatsOpen && (projHasActive || unlinkedHasActive));
      const lbl = findOne(statsToggle, '.ag-settings-stats-lbl');
      if (lbl) setLeafText(lbl, L('统计', 'Stats'));
    }

    const bindSubHdr = (hdrEl, isOpen, hasActiveChild, onToggle) => {
      if (!hdrEl) return;
      writeAttr(hdrEl, 'data-ag-stats-subhdr', '1');
      writeAttr(hdrEl, 'data-ag-stats-open', isOpen ? 'true' : 'false');
      writeAttr(hdrEl, 'data-ag-stats-active', !isOpen && hasActiveChild ? 'true' : 'false');
      writeAttr(hdrEl, 'role', 'button');
      writeAttr(hdrEl, 'tabindex', '0');
      writeAttr(hdrEl, ATTR_ARIA_EXPANDED, isOpen ? 'true' : 'false');
      if (!findOne(hdrEl, '.ag-settings-subhdr-chev')) {
        const chev = h(
          'span',
          { className: 'ag-settings-subhdr-chev', 'data-ag-i18n-ignore': '1', 'aria-hidden': 'true' },
          iconChevronDown16(13, '1.5')
        );
        appendNode(hdrEl, chev);
      }
      if (settingsStatsOpen) dropAttr(hdrEl, ATTR_AG_STATS_HIDDEN);
      else writeAttr(hdrEl, ATTR_AG_STATS_HIDDEN, '1');
      if (!hdrEl.__agStatsBound) {
        hdrEl.__agStatsBound = true;
        const onClick = (e) => {
          if (e.target && e.target !== hdrEl && e.target.closest && nearest(e.target, 'button, a, input, select')) { return; }
          stopEvent(e);
          onToggle();
        };
        const onKeyDown = (e) => {
          if (e.target && e.target !== hdrEl && e.target.closest && nearest(e.target, 'button, a, input, select')) { return; }
          if (e.key === 'Enter' || e.key === ' ') { stopEvent(e); onToggle(); }
        };
        hdrEl.__agStatsHandlers = { onClick, onKeyDown };
        bindEvent(hdrEl, 'click', onClick);
        bindEvent(hdrEl, 'keydown', onKeyDown);
      }
    };
    bindSubHdr(projHdr, settingsStatsProjOpen, projHasActive, () => {
      settingsStatsProjOpen = !settingsStatsProjOpen;
      syncSettingsStatsGroup(sidebar);
    });
    if (projList) {
      writeAttr(projList, ATTR_AG_STATS_LIST, '1');
      if (settingsStatsOpen && settingsStatsProjOpen) dropAttr(projList, ATTR_AG_STATS_HIDDEN);
      else writeAttr(projList, ATTR_AG_STATS_HIDDEN, '1');
    }
    bindSubHdr(unlinkedHdr, settingsStatsUnlinkedOpen, unlinkedHasActive, () => {
      settingsStatsUnlinkedOpen = !settingsStatsUnlinkedOpen;
      syncSettingsStatsGroup(sidebar);
    });
    if (unlinkedList) {
      writeAttr(unlinkedList, ATTR_AG_STATS_LIST, '1');
      if (settingsStatsOpen && settingsStatsUnlinkedOpen) dropAttr(unlinkedList, ATTR_AG_STATS_HIDDEN);
      else writeAttr(unlinkedList, ATTR_AG_STATS_HIDDEN, '1');
    }
  }

  function closeClaudeUxSettingsPane() {
    if (settingsRightRef) dropAttr(settingsRightRef, ATTR_AG_CLAUDE_SETTINGS_OPEN);
    if (settingsSidebarRef) dropAttr(settingsSidebarRef, ATTR_AG_CLAUDE_NAV_OPEN);
    if (settingsNavBtn) {
      settingsNavBtn.classList.remove(KEY_BG_SIDEBAR_SECONDARY);
      dropAttr(settingsNavBtn, ATTR_ARIA_CURRENT);
    }
    if (settingsPanelEl) settingsPanelEl.hidden = true;
  }

  function onNativeSettingsNavClick(e) {
    if (
      e.target && e.target.closest &&
      !nearest(e.target, '#ag-claude-ux-settings-nav, #ag-settings-stats-wrap, [data-ag-stats-subhdr="1"]') &&
      nearest(e.target, 'button')
    ) { closeClaudeUxSettingsPane(); requestAnimationFrame(() => syncSettingsStatsGroup()); }
  }

  function openClaudeUxSettingsPane() {
    if (!settingsSidebarRef || !settingsRightRef || !settingsNavBtn) return;
    writeAttr(settingsSidebarRef, ATTR_AG_CLAUDE_NAV_OPEN, 'true');
    writeAttr(settingsRightRef, ATTR_AG_CLAUDE_SETTINGS_OPEN, 'true');
    settingsNavBtn.classList.add(KEY_BG_SIDEBAR_SECONDARY);
    writeAttr(settingsNavBtn, ATTR_ARIA_CURRENT, 'page');
    syncSettingsStatsGroup(settingsSidebarRef);
    if (!settingsPanelEl || settingsPanelEl.parentElement !== settingsRightRef) {
      if (settingsPanelEl) settingsPanelEl.remove();
      const panel = newElement('div', { id: 'ag-claude-ux-settings-panel', [ATTR_AG_I18N_IGNORE]: '1', 'role': 'region' });
      appendNode(settingsRightRef, panel);
      settingsPanelEl = panel;
    }
    writeAttr(settingsPanelEl, ATTR_ARIA_LABEL, L('AGY Studio 设置', 'AGY Studio Settings'));
    settingsPanelEl.hidden = false;
    settingsRightRef.scrollTop = 0;
    rt.scheduleSync(['settings'], true);
  }

  function updateSettingsNavLabel() {
    if (settingsNavBtn) { setAttr(settingsNavBtn, ATTR_ARIA_LABEL, L('AGY Studio 设置', 'AGY Studio Settings')); }
    if (settingsPanelEl) { writeAttr(settingsPanelEl, ATTR_ARIA_LABEL, L('AGY Studio 设置', 'AGY Studio Settings')); }
  }

  function detachSettingsPanel() {
    closeClaudeUxSettingsPane();
    cleanupSettingsStatsGroup(settingsSidebarRef || pageElement(SEL_SETTINGS_SIDEBAR));
    if (settingsSidebarRef) { unbindEvent(settingsSidebarRef, 'click', onNativeSettingsNavClick, true); }
    if (settingsNavWrap && settingsNavWrap.parentNode) settingsNavWrap.remove();
    if (settingsPanelEl && settingsPanelEl.parentNode) settingsPanelEl.remove();
    settingsSidebarRef = null;
    settingsRightRef = null;
    settingsNavWrap = null;
    settingsNavBtn = null;
    settingsPanelEl = null;
  }

  function reconcileSettingsPanel() {
    if (rtState.disposed) return;
    const sb = pageElement(SEL_SETTINGS_SIDEBAR);
    if (!sb) {
      if (settingsSidebarRef || settingsStatsBtnWrap) {
        settingsStatsOpen = false;
        settingsStatsProjOpen = false;
        settingsStatsUnlinkedOpen = false;
        detachSettingsPanel();
      }
      return;
    }
    if (settingsNavWrap && settingsNavWrap.isConnected && settingsSidebarRef === sb) {
      if (!settingsRightRef || !settingsRightRef.isConnected) {
        const splitRootLive =
          nearest(sb, SEL_SPLIT_ROOT_TRUE_SPLIT_ROOT) ||
          (sb.parentElement && sb.parentElement.parentElement && sb.parentElement.parentElement.parentElement);
        const rightOuterLive =
          splitRootLive?.children?.length >= 2 ? splitRootLive.children[splitRootLive.children.length - 1] : null;
        const rightContentLive = (rightOuterLive && rightOuterLive.firstElementChild) || rightOuterLive;
        if (rightContentLive) settingsRightRef = rightContentLive;
      }
      syncSettingsStatsGroup(sb);
      return;
    }
    if (settingsSidebarRef && settingsSidebarRef !== sb) { detachSettingsPanel(); }
    const anchorBtn =
      findOne(sb, SEL_BUTTON_SETTINGS_NAV_ITEM_APPEARANCE) || findOne(sb, 'button[data-testid="settings-nav-item-General"]') ||
      findOne(sb, SEL_BUTTON_SETTINGS_NAV_ITEM_NOT_SETTINGS_NAV_ITEM_STATS);
    const splitRoot =
      nearest(sb, SEL_SPLIT_ROOT_TRUE_SPLIT_ROOT) ||
      (sb.parentElement && sb.parentElement.parentElement && sb.parentElement.parentElement.parentElement);
    const rightOuter = splitRoot?.children?.length >= 2 ? splitRoot.children[splitRoot.children.length - 1] : null;
    const rightContent = (rightOuter && rightOuter.firstElementChild) || rightOuter;
    if (!anchorBtn || !anchorBtn.parentElement || !anchorBtn.parentElement.parentElement || !rightContent) {
      syncSettingsStatsGroup(sb);
      return;
    }
    settingsSidebarRef = sb;
    settingsRightRef = rightContent;
    const navWrap = newElement('div', { id: 'ag-claude-ux-settings-nav', [ATTR_AG_I18N_IGNORE]: '1' });
    navWrap.className = anchorBtn.parentElement.className || 'relative group/nav-item mx-2';
    const btn = newElement('button', { type: 'button', [ATTR_TESTID]: 'settings-nav-item-ClaudeUX' });
    btn.className = (anchorBtn.className || '').replace(/\bbg-sidebar-secondary\b/g, 'hover:bg-sidebar-muted');
    setChildren(btn, classSpan(h, 'truncate', null, STUDIO_BRAND_NAME));
    setAttr(btn, ATTR_ARIA_LABEL, L('AGY Studio 设置', 'AGY Studio Settings'));
    bindEvent(btn, 'click', () => openClaudeUxSettingsPane());
    appendNode(navWrap, btn);
    anchorBtn.parentElement.insertAdjacentElement('afterend', navWrap);
    bindEvent(sb, 'click', onNativeSettingsNavClick, true);
    settingsNavWrap = navWrap;
    settingsNavBtn = btn;
    syncSettingsStatsGroup(sb);
  }

  return {
    getSidebarRef: () => settingsSidebarRef, reconcileSettingsPanel, detachSettingsPanel, syncSettingsStatsGroup,
    updateSettingsNavLabel,
  };
}
