/**
 * Claude-Style Projects Workspace Orchestrator (#ag-claude-projects-view Grid & Detail).
 */
import { createProjectSharedContext } from './shared.mjs';
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, setChildren, renderIcon } from '../../core/dom-svg.mjs';
import { createProjectMentionsMedia } from './mentions-media.mjs';
import { createProjectNativeStore } from './native-store.mjs';
import { createProjectModals } from './modals.mjs';
import { createProjectWorkspaceUi } from './workspace-ui.mjs';
import { createConvProjectTopbar } from './conv-topbar.mjs';
import { createWorktreeUiController } from './worktree-ui.mjs';
import { createProjectGovernanceUi } from './governance-ui.mjs';
import { createProjectSuggestionsController } from './suggestions-ui.mjs';
import { createHandoffLaunchHelper } from './handoff-launch.mjs';
import { createProjectDetailView } from './detail-view.mjs';
import {
  computeProjectsOverlayMetrics,
  findLeftSidebarEl,
  findLeftSidebarTrackEl,
  measureTopMenuBarHeight,
  syncWinTopBarCssVar,
} from './chrome-geometry.mjs';

export function createProjectsModule(rt, modelApi) {
  const ctx = createProjectSharedContext(rt, modelApi);
  const {
    FEAT,
    L,
    rtState,
    frame,
    later,
    escapeHtml,
    setLeafText,
    pState,
    ICONS,
    pHooks,
    activeReactFiber,
    getActiveCascadeId,
    syncSidebarHideNativeProjects,
    syncCustomizationsEnhancement,
    navigateSidebarConversation,
  } = ctx;
  const {
    SVG_CLAUDE_PROJECTS_ICON,
    RECENT_MORE_SVG,
  } = ICONS;
  const {
    displayEffortLabel,
    discoverModelSelectorApi,
    buildModelCatalog,
    pickVariantForFamily,
    syncProjectDetailModelTrigger,
    applyModelSelectionOption,
  } = modelApi;

  const nativeStore = createProjectNativeStore(ctx);
  const mentionsMedia = createProjectMentionsMedia(ctx);
  const modals = createProjectModals(ctx);
  const workspaceUi = createProjectWorkspaceUi(ctx);
  const worktreeUi = createWorktreeUiController(ctx);
  const suggestionsUi = createProjectSuggestionsController(ctx);

  const {
    clearNewProjectWatcher,
    decodeFileUriToPath,
    formatShortHomePath,
    formatProjectTimeAgo,
    resolveProjectsStoreAndBindings,
    collectNativeProjects,
    collectNativeProjectStubs,
    closeProjectActionMenu,
    renderProjectActionMenu,
    openProjectActionMenu,
    renderRenameProjectModal,
    saveProjectContextDelta,
    refreshProjectsContexts,
  } = nativeStore;

  const {
    getProjectMentionMap,
    closePdMentionMenu,
    appendDroppedMentionsToPdComposer,
    buildComposerSubmitChunks,
  } = mentionsMedia;

  const {
    openProjectInstructionsModal,
    renderProjectContextModal,
    renderProjectScheduledModal,
  } = modals;

  const {
    emitProjectsEvent,
    fetchProjectWorkspaceStatus,
    buildProjectsGridView,
  } = workspaceUi;

  const governanceUi = createProjectGovernanceUi({
    FEAT,
    L,
    rtState,
    pState,
    pHooks,
    escapeHtml,
    showProjectsFloatingNotice: (...args) => showProjectsFloatingNotice(...args),
    fetchProjectWorkspaceStatus,
  });

  let cachedTopBarHeight = -1;
  let cachedTopBarWinW = 0;
  let cachedTopBarDpr = 0;
  let topBarListenersBound = false;

  const invalidateTopBarHeightCache = () => {
    cachedTopBarHeight = -1;
  };

  function getCachedTopMenuBarHeight() {
    const curW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0;
    const curDpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
    if (cachedTopBarHeight > 0 && curW === cachedTopBarWinW && curDpr === cachedTopBarDpr && !rtState.projectsViewOpen) {
      return cachedTopBarHeight;
    }
    const h = measureTopMenuBarHeight();
    cachedTopBarHeight = h;
    cachedTopBarWinW = curW;
    cachedTopBarDpr = curDpr;
    return h;
  }

  function ensureTopBarCacheListeners() {
    if (topBarListenersBound || typeof window === 'undefined') return;
    topBarListenersBound = true;
    window.addEventListener('resize', invalidateTopBarHeightCache);
    window.addEventListener('popstate', invalidateTopBarHeightCache);
    window.visualViewport?.addEventListener?.('resize', invalidateTopBarHeightCache);
    document?.addEventListener?.('fullscreenchange', invalidateTopBarHeightCache);
  }

  function positionProjectsOverlay() {
    const topBarPx = getCachedTopMenuBarHeight();
    syncWinTopBarCssVar(topBarPx);
    if (!pState.projectsViewEl || !rtState.projectsViewOpen) return;
    const sidebar = findLeftSidebarEl();
    const track = sidebar ? findLeftSidebarTrackEl(sidebar) : null;
    const winW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0;
    const sidebarRect = sidebar && typeof sidebar.getBoundingClientRect === 'function' ? sidebar.getBoundingClientRect() : null;
    const trackRect =
      track && track !== sidebar && typeof track.getBoundingClientRect === 'function'
        ? track.getBoundingClientRect()
        : null;
    const { leftPx, topPx, collapsed, safeLeftPad } = computeProjectsOverlayMetrics({
      sidebarRect,
      trackRect,
      topBarPx,
      winW,
    });
    if (topPx > 0) syncWinTopBarCssVar(topPx);
    const leftStr = `${leftPx}px`;
    const topStr = `${topPx}px`;
    const collapsedStr = collapsed ? 'true' : 'false';
    const padStr = `${safeLeftPad}px`;
    if (pState.projectsViewEl.style.left !== leftStr) pState.projectsViewEl.style.left = leftStr;
    if (pState.projectsViewEl.style.getPropertyValue('--ag-proj-top') !== topStr) pState.projectsViewEl.style.setProperty('--ag-proj-top', topStr);
    if (pState.projectsViewEl.getAttribute('data-sidebar-collapsed') !== collapsedStr) pState.projectsViewEl.setAttribute('data-sidebar-collapsed', collapsedStr);
    if (pState.projectsViewEl.style.getPropertyValue('--ag-proj-topbar-pl') !== padStr) pState.projectsViewEl.style.setProperty('--ag-proj-topbar-pl', padStr);
  }

  function ensureProjectsSidebarObserver() {
    if (typeof ResizeObserver === 'undefined') return;
    const sb = findLeftSidebarEl();
    const track = sb ? findLeftSidebarTrackEl(sb) : null;
    if (!sb || (pState.projectsSidebarRoTarget === sb && pState.projectsSidebarRoTrack === track)) return;
    if (pState.projectsSidebarRo) {
      try {
        pState.projectsSidebarRo.disconnect();
      } catch {}
    }
    pState.projectsSidebarRoTarget = sb;
    pState.projectsSidebarRoTrack = track;
    pState.projectsSidebarRo = new ResizeObserver(() => positionProjectsOverlay());
    try {
      pState.projectsSidebarRo.observe(sb);
      if (track && track !== sb) pState.projectsSidebarRo.observe(track);
    } catch {}
  }

  function updateProjectsNavActiveVisual() {
    const btn = document.getElementById('ag-claude-projects-nav-btn');
    if (!btn) return;
    const actStr = rtState.projectsViewOpen ? 'true' : 'false';
    const curStr = rtState.projectsViewOpen ? 'page' : 'false';
    if (btn.getAttribute('data-active') !== actStr) btn.setAttribute('data-active', actStr);
    if (btn.getAttribute('aria-current') !== curStr) btn.setAttribute('aria-current', curStr);
    const lbl = btn.querySelector('.ag-proj-nav-label');
    const nextLbl = L('项目', 'Projects');
    if (lbl) setLeafText(lbl, nextLbl);
  }

  let projectsOpenedPathname = '';
  let sharedModalEscBound = false;

  function isCustomizationsModalKind(st) {
    return Boolean(st && (st.kind === 'addSkill' || st.kind === 'addAgent'));
  }

  function onSharedModalEscKeyDown(e) {
    if (rtState.disposed || e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
    if (!rtState.projectsModalEl || !rtState.projectsModalEl.isConnected) return;
    if (pState.projectsDocListenerBound) return; // handled by onProjectsGlobalKeyDown when Projects is enabled
    e.preventDefault();
    e.stopPropagation();
    closeProjectsModal();
  }

  function ensureSharedModalEscBound() {
    if (sharedModalEscBound) return;
    sharedModalEscBound = true;
    document.addEventListener('keydown', onSharedModalEscKeyDown, true);
  }

  function closeProjectsModal() {
    rtState.projectsModalState = null;
    if (rtState.projectsModalEl) {
      rtState.projectsModalEl.remove();
      rtState.projectsModalEl = null;
    }
  }

  function closePdModelMenu() {
    pState.pdModelMenuOpen = false;
    if (pState.pdModelMenuEl) {
      pState.pdModelMenuEl.remove();
      pState.pdModelMenuEl = null;
    }
    const btn = document.getElementById('ag-pd-model-btn');
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.removeAttribute('data-ag-model-open');
    }
  }

  function renderPdModelMenu(pdBtn) {
    const api = discoverModelSelectorApi(pdBtn);
    if (!api) return;
    const cat = buildModelCatalog(api);
    const activeFamName = cat.activeFamily ? cat.activeFamily.baseName : '';
    const activeEffort = (cat.activeVariant && cat.activeVariant.effort) || 'Medium';

    if (pState.pdModelMenuEl) pState.pdModelMenuEl.remove();
    const menu = document.createElement('div');
    menu.id = 'ag-pd-model-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-open', 'true');
    menu.setAttribute('data-ag-i18n-ignore', '1');

    const addRow = (fam) => {
      const isAct = fam.baseName === activeFamName;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'ag-pd-mm-row';
      row.setAttribute('role', 'menuitem');
      row.setAttribute('data-ag-pd-model-family', fam.baseName);
      row.setAttribute('data-active', isAct ? 'true' : 'false');
      const v = pickVariantForFamily(fam, activeEffort);
      const effText = v && v.effort ? displayEffortLabel(v.effort) : '';
      setChildren(
        row,
        h('span', { className: 'ag-pd-mm-name' }, fam.baseName),
        h('span', { className: 'ag-pd-mm-meta' }, effText || '', isAct && h('span', { className: 'ag-pd-mm-check', 'aria-hidden': 'true' }, '✓'))
      );
      row.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const chosen = pickVariantForFamily(fam, activeEffort);
        if (chosen && chosen.opt) applyModelSelectionOption(api, chosen.opt, chosen.plannerOpt);
        closePdModelMenu();
        syncProjectDetailModelTrigger();
      });
      menu.appendChild(row);
    };

    for (const fam of cat.primaryFamilies) addRow(fam);
    if (cat.moreFamilies.length) {
      const div = document.createElement('div');
      div.className = 'ag-pd-mm-sep';
      menu.appendChild(div);
      for (const entry of cat.moreFamilies) addRow(entry.fam);
    }

    if (cat.activeFamily && cat.activeFamily.variants.length > 1) {
      const effWrap = document.createElement('div');
      effWrap.className = 'ag-pd-mm-effs';
      for (const v of cat.activeFamily.variants) {
        if (!v.effort) continue;
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'ag-pd-mm-eff';
        pill.setAttribute('data-active', v.effort === activeEffort ? 'true' : 'false');
        pill.textContent = displayEffortLabel(v.effort);
        pill.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          applyModelSelectionOption(api, v.opt, v.plannerOpt);
          closePdModelMenu();
          syncProjectDetailModelTrigger();
        });
        effWrap.appendChild(pill);
      }
      if (effWrap.childElementCount) menu.appendChild(effWrap);
    }

    const host = pdBtn.closest('.ag-pd-composer-right') || pdBtn.parentElement || pState.projectsViewEl;
    if (!host) return;
    host.appendChild(menu);
    pState.pdModelMenuEl = menu;
    pState.pdModelMenuOpen = true;
    pdBtn.setAttribute('aria-expanded', 'true');
    pdBtn.setAttribute('data-ag-model-open', 'true');
  }

  function togglePdModelMenu(pdBtn) {
    if (pState.pdModelMenuOpen) {
      closePdModelMenu();
    } else {
      renderPdModelMenu(pdBtn);
    }
  }

  const convTopbar = createConvProjectTopbar({
    FEAT,
    L,
    rtState,
    pState,
    escapeHtml,
    later,
    getActiveCascadeId,
    decodeFileUriToPath,
    formatShortHomePath,
    resolveProjectsStoreAndBindings,
    collectNativeProjects,
    openProjectsView: (...args) => openProjectsView(...args),
    startNewChatInProject: (...args) => startNewChatInProject(...args),
    showProjectsFloatingNotice: (...args) => showProjectsFloatingNotice(...args),
    worktreeUi,
    governanceUi,
    fetchProjectWorkspaceStatus,
  });

  function closeProjectsView(opts = {}) {
    clearNewProjectWatcher();
    closeProjectActionMenu();
    closePdMentionMenu();
    closePdModelMenu();
    const keepCustModal = !opts.forceCloseAllModals && isCustomizationsModalKind(rtState.projectsModalState);
    if (!rtState.projectsViewOpen && (keepCustModal || !rtState.projectsModalEl)) return;
    if (!keepCustModal) closeProjectsModal();
    pState.projectFolderDropdownOpen = false;
    pState.projectFolderSearch = '';
    pState.pdDirtyExpanded = false;
    pState.pdExpandedCommitHash = '';
    pState.pdBreadcrumbMenuOpen = false;
    rtState.projectsViewOpen = false;
    projectsOpenedPathname = '';
    if (pState.projectsViewEl) {
      pState.projectsViewEl.setAttribute('data-open', 'false');
    }
    emitProjectsEvent('agy:projects-rendered');
    if (typeof window !== 'undefined') window.__agyMagaKernel?.markDirty?.(['composer'], false);
    updateProjectsNavActiveVisual();
    convTopbar.sync();
  }

  function isNativeModalDialogOpen() {
    const dialogs = document.querySelectorAll('[role="dialog"], .agy-dialog, [role="menu"], [role="listbox"], [data-popover-popup]');
    for (const el of dialogs) {
      if (
        !el ||
        !el.isConnected ||
        el.closest(
          '#ag-claude-project-modal, #ag-claude-projects-view, #ag-claude-quota-popover, #ag-recent-row-menu, #ag-project-action-menu, #agy-conv-project-menu'
        )
      ) {
        continue;
      }
      if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) continue;
      try {
        const cs = window.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) continue;
      } catch {}
      return true;
    }
    return false;
  }

  function onProjectsGlobalClick(e) {
    if (!rtState.projectsViewOpen) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-testid="sidebar-toggle"]')) {
      frame(() => {
        ensureProjectsSidebarObserver();
        positionProjectsOverlay();
      });
      later(() => {
        ensureProjectsSidebarObserver();
        positionProjectsOverlay();
      }, 160);
      later(() => {
        ensureProjectsSidebarObserver();
        positionProjectsOverlay();
      }, 320);
      return;
    }
    if (pState.pdMentionState.open && !t.closest('.ag-pd-composer-anchor, #ag-pd-mention-popover')) {
      closePdMentionMenu();
    }
    if (pState.pdModelMenuOpen && !t.closest('#ag-pd-model-menu, #ag-pd-model-btn')) {
      closePdModelMenu();
    }
    if (pState.pdBreadcrumbMenuOpen && !t.closest('.ag-pd-crumb-wrap')) {
      pState.pdBreadcrumbMenuOpen = false;
      renderProjectsView();
    }
    if (pState.projectFolderDropdownOpen && !t.closest('[data-ag-pd-folder-menu], [data-ag-pd-folder-toggle]')) {
      pState.projectFolderDropdownOpen = false;
      pState.projectFolderSearch = '';
      if (pState.projectsViewEl) {
        const openMenu = pState.projectsViewEl.querySelector('[data-ag-pd-folder-menu]');
        if (openMenu) openMenu.remove();
        const toggleBtn = pState.projectsViewEl.querySelector('[data-ag-pd-folder-toggle]');
        if (toggleBtn) toggleBtn.setAttribute('data-open', 'false');
      }
    }
    if (
      t.closest(
        '#ag-claude-projects-nav-btn, #ag-claude-projects-view, #ag-claude-project-modal, #ag-recent-row-menu, #ag-project-action-menu, .agy-dialog, [role="dialog"]'
      )
    ) {
      return;
    }
    if (
      t.closest(
        'a[href="/"], [data-testid="new-conversation-button"], [data-testid="automations-button"], a[href="/customizations"], [data-testid="settings-button"], [data-testid="conversation-row-sidebar"], #ag-claude-recent-section [data-ag-recent-new], #ag-claude-sidebar-projects [data-ag-sbp-new-chat]'
      ) ||
      (t.closest('#ag-claude-recent-section .ag-recent-row') &&
        !t.closest('[data-ag-recent-pin], [data-ag-recent-menu], [data-ag-recent-rename-input]')) ||
      (t.closest('#ag-claude-sidebar-projects .ag-sbp-row') &&
        !t.closest('[data-ag-sbp-pin], [data-ag-sbp-menu], [data-ag-sbp-rename-input]'))
    ) {
      closeProjectsView();
    }
  }

  function onProjectsGlobalKeyDown(e) {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
    /* Let sidebar inline rename, recent row menu, model/quota popovers handle Escape first */
    if (
      (e.target && e.target.closest && e.target.closest('[data-ag-recent-rename-input], [data-ag-sbp-rename-input]')) ||
      document.getElementById('ag-recent-row-menu') ||
      rtState.quotaPopoverOpen
    ) {
      return;
    }
    if (pState.pdModelMenuOpen) {
      e.preventDefault();
      e.stopPropagation();
      closePdModelMenu();
    } else if (pState.pdMentionState.open) {
      e.preventDefault();
      e.stopPropagation();
      closePdMentionMenu();
    } else if (pState.projectMenuState) {
      e.preventDefault();
      e.stopPropagation();
      closeProjectActionMenu();
    } else if (rtState.projectsModalEl && rtState.projectsModalEl.isConnected) {
      e.preventDefault();
      e.stopPropagation();
      closeProjectsModal();
    } else if (isNativeModalDialogOpen()) {
      return;
    } else if (pState.pdBreadcrumbMenuOpen) {
      e.preventDefault();
      e.stopPropagation();
      pState.pdBreadcrumbMenuOpen = false;
      renderProjectsView();
    } else if (pState.projectFolderDropdownOpen) {
      e.preventDefault();
      e.stopPropagation();
      pState.projectFolderDropdownOpen = false;
      pState.projectFolderSearch = '';
      renderProjectsView();
    } else if (rtState.projectsViewOpen && pState.activeProjectId) {
      e.preventDefault();
      e.stopPropagation();
      pState.activeProjectId = null;
      pState.projectSelectedFolderPath = '';
      renderProjectsView();
    } else if (rtState.projectsViewOpen) {
      e.preventDefault();
      e.stopPropagation();
      closeProjectsView();
    }
  }

  function findNativeNewProjectEntryAction(addBtn) {
    if (!addBtn) return null;
    let f = activeReactFiber(addBtn);
    for (let d = 0; f && d < 24; d++, f = f.return) {
      for (let h = f.memoizedState; h; h = h.next) {
        const ms = h.memoizedState;
        const list = Array.isArray(ms) && Array.isArray(ms[0]) ? ms[0] : Array.isArray(ms) ? ms : null;
        if (!list || !list.length) continue;
        for (const it of list) {
          if (!it || typeof it !== 'object' || it.disabled || typeof it.onClick !== 'function') continue;
          const lbl = String(it.label || it.title || '').trim();
          if (
            it.type === 'NEW_PROJECT' ||
            /^(new project|create(?: new)? project|新建项目)$/i.test(lbl)
          ) {
            return () => it.onClick();
          }
        }
      }
    }
    return null;
  }

  let knownNativeProjectIds = null;
  let onboardingRetryTimer = 0;

  function handleNewlyCreatedProject(proj, { navigateInOverlay = false } = {}) {
    if (rtState.disposed || !proj) return;
    if (proj.id && knownNativeProjectIds) {
      knownNativeProjectIds.add(proj.id);
    }
    if (rtState.projectsViewOpen && navigateInOverlay) {
      enterProjectWorkspace(proj);
      return;
    }
    if (!proj.dirPath) return;
    pState.govOnboardingByProj[proj.dirPath] = Date.now();
    if (!rtState.projectsViewOpen) {
      convTopbar.sync();
    } else {
      renderProjectsView();
    }
    const attemptFetch = (allowRetry) => {
      Promise.resolve(fetchProjectWorkspaceStatus(proj.dirPath, { force: true }))
        .then((res) => {
          if (rtState.disposed) return;
          if (res && res.ok) {
            if (!rtState.projectsViewOpen) convTopbar.sync();
            else renderProjectsView();
            return;
          }
          if (allowRetry) {
            if (onboardingRetryTimer) clearTimeout(onboardingRetryTimer);
            onboardingRetryTimer = later(() => {
              onboardingRetryTimer = 0;
              if (!rtState.disposed) attemptFetch(false);
            }, 1500);
          }
        })
        .catch(() => {});
    };
    attemptFetch(true);
  }

  function armNewProjectCompletionWatcher(store, bindings) {
    clearNewProjectWatcher();
    if (!store || typeof store.subscribe !== 'function' || typeof store.getState !== 'function') {
      return;
    }
    const beforeIds = new Set(collectNativeProjects().map((p) => p.id));
    const readSearchProj = () => {
      const loc = bindings && bindings.router && bindings.router.state && bindings.router.state.location;
      return (loc && loc.search && loc.search.project) || '';
    };
    const beforeSearchProj = readSearchProj();
    let sawDialogOpen = false;
    let closeGraceTimer = 0;
    let lastWatchSig = '';

    const onCreated = (proj) => {
      clearNewProjectWatcher();
      handleNewlyCreatedProject(proj, { navigateInOverlay: true });
    };

    const unsub = store.subscribe(() => {
      if (rtState.disposed) {
        clearNewProjectWatcher();
        return;
      }
      const st = store.getState();
      const rawList = (st && st.sidebarProjects && st.sidebarProjects.projects) || [];
      const isOpen = Boolean((st && st.newProject && st.newProject.isOpen) || isNativeModalDialogOpen());
      const nextSearchProj = readSearchProj();
      const watchSig = `${isOpen ? 1 : 0}|${nextSearchProj}|${rawList.length}|${rawList.map((p) => (p && p.id) || '').join(',')}`;
      if (watchSig === lastWatchSig) return;
      lastWatchSig = watchSig;

      if (isOpen) {
        sawDialogOpen = true;
        if (closeGraceTimer) {
          clearTimeout(closeGraceTimer);
          closeGraceTimer = 0;
        }
      }
      const curProjects = collectNativeProjects();
      const created = curProjects.find((p) => p.id && !beforeIds.has(p.id));
      if (created) {
        onCreated(created);
        return;
      }
      if (sawDialogOpen && !isOpen && nextSearchProj && nextSearchProj !== beforeSearchProj) {
        const selectedExisting = curProjects.find((p) => p.id === nextSearchProj);
        if (selectedExisting) {
          onCreated(selectedExisting);
          return;
        }
      }
      if (sawDialogOpen && !isOpen && !closeGraceTimer) {
        closeGraceTimer = later(() => {
          clearNewProjectWatcher();
        }, 2500);
      }
    });

    const maxTimer = later(() => {
      clearNewProjectWatcher();
    }, 60000);

    pState.newProjectWatchCleanup = () => {
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = 0;
      }
      if (maxTimer) clearTimeout(maxTimer);
      if (typeof unsub === 'function') unsub();
    };
  }

  function triggerNativeNewProject() {
    const addBtn = document.querySelector('[data-testid="sidebar-add-project-button"]');
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const directEntryAction = findNativeNewProjectEntryAction(addBtn);
    const st = store && typeof store.getState === 'function' ? store.getState() : null;
    const hasNewProjectSlice = Boolean(
      st && st.newProject && typeof st.newProject === 'object' && store && typeof store.dispatch === 'function'
    );

    if (directEntryAction) {
      armNewProjectCompletionWatcher(store, bindings);
      directEntryAction();
      return;
    }

    if (hasNewProjectSlice) {
      armNewProjectCompletionWatcher(store, bindings);
      store.dispatch({ type: 'newProject/reset' });
      store.dispatch({ type: 'newProject/setStep', payload: 'folderSelection' });
      store.dispatch({ type: 'newProject/setIsOpen', payload: true });
      return;
    }

    if (!addBtn) return;

    const isMultiMenuTrigger =
      addBtn.hasAttribute('data-base-ui-click-trigger') ||
      addBtn.getAttribute('aria-haspopup') === 'dialog' ||
      addBtn.getAttribute('aria-haspopup') === 'menu';

    if (isMultiMenuTrigger) {
      armNewProjectCompletionWatcher(store, bindings);
      addBtn.click();
      later(() => {
        if (rtState.disposed) return;
        const popups = document.querySelectorAll('[data-popover-popup], [role="menu"], [role="dialog"]');
        for (const pop of popups) {
          if (!pop || pop.closest('#ag-claude-project-modal, #ag-claude-projects-view, .agy-dialog')) continue;
          const items = pop.querySelectorAll('button, [role="menuitem"], [role="option"], .main-row-trigger');
          for (const item of items) {
            const txt = String(item.textContent || '').trim();
            if (/^(new project|create(?: new)? project|新建项目)$/i.test(txt)) {
              item.click();
              return;
            }
          }
        }
      }, 24);
      return;
    }

    armNewProjectCompletionWatcher(store, bindings);
    closeProjectsView();
    addBtn.click();
  }

  function openConversationFromProject(cid) {
    const { bindings } = resolveProjectsStoreAndBindings();
    closeProjectsView();
    if (cid) navigateSidebarConversation(cid, bindings);
  }

  function buildFallbackMediaObjects(mediaList) {
    const zeroTs = typeof BigInt === 'function' ? BigInt(0) : 0;
    return mediaList.map((m) => ({
      $typeName: 'exa.codeium_common_pb.Media',
      mimeType: m.mimeType || 'image/png',
      description: m.name || 'pasted-image.png',
      payload: { case: 'inlineData', value: m.bytes || new Uint8Array(0) },
      uri: '',
      thumbnail: m.bytes || new Uint8Array(0),
      durationSeconds: 0,
      mediaId: '',
      displayName: '',
      startTimeMs: zeroTs,
      endTimeMs: zeroTs,
      fps: 0,
      mediaResolution: 0,
      contentLayers: [],
      documentContentLayers: [],
      visibleCells: '',
      spreadsheetContentLayers: []
    }));
  }

  let floatToastTimer = 0;

  function showProjectsFloatingNotice(msg, actionOpts = null) {
    if (rtState.disposed || !document.body || !msg) return;
    if (floatToastTimer) {
      clearTimeout(floatToastTimer);
      floatToastTimer = 0;
    }
    const old = document.getElementById('ag-projects-float-toast');
    if (old) old.remove();
    const toast = document.createElement('div');
    toast.id = 'ag-projects-float-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('data-maga-own', '1');
    toast.setAttribute('data-ag-i18n-ignore', '1');
    const hasAction = Boolean(actionOpts && typeof actionOpts.onAction === 'function' && actionOpts.actionLabel);
    toast.style.cssText =
      `position:fixed;bottom:24px;right:24px;z-index:2147483000;max-width:400px;padding:10px 14px;border-radius:10px;background:rgba(30,30,30,0.92);color:#fff;font-size:13px;line-height:1.4;box-shadow:0 8px 24px rgba(0,0,0,0.28);pointer-events:${hasAction ? 'auto' : 'none'};${hasAction ? 'display:inline-flex;align-items:center;gap:10px;' : ''}`;
    if (hasAction) {
      const txtEl = document.createElement('span');
      txtEl.textContent = msg;
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'ag-proj-toast-act';
      actBtn.setAttribute('data-ag-proj-toast-act', 'true');
      actBtn.textContent = String(actionOpts.actionLabel);
      actBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (floatToastTimer) {
          clearTimeout(floatToastTimer);
          floatToastTimer = 0;
        }
        if (toast.isConnected) toast.remove();
        actionOpts.onAction();
      });
      toast.appendChild(txtEl);
      toast.appendChild(actBtn);
    } else {
      toast.textContent = msg;
    }
    document.body.appendChild(toast);
    floatToastTimer = later(() => {
      floatToastTimer = 0;
      if (toast.isConnected) toast.remove();
    }, hasAction ? 7000 : 4500);
  }

  function startNewChatInProject(project, initialPrompt = '', mentionEntries = [], mediaEntries = [], rollbackDraft = null, launchOpts = null) {
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const prompt = String(initialPrompt || '').trim();
    const submitChunks = buildComposerSubmitChunks(prompt, mentionEntries);
    const mediaList = Array.isArray(mediaEntries) ? mediaEntries.filter(Boolean) : [];
    const prevInputBox = document.getElementById('antigravity.agentSidePanelInputBox');
    const prevPath =
      bindings && bindings.router && bindings.router.state && bindings.router.state.location
        ? bindings.router.state.location.pathname
        : '';
    const wasOnHome = prevPath === '/';

    const restoreComposerDraftOnFailure = () => {
      if (!rollbackDraft || !project || !project.id) return;
      if (rollbackDraft.raw) pState.projectComposerDrafts.set(project.id, rollbackDraft.raw);
      if (Array.isArray(rollbackDraft.mediaArr) && rollbackDraft.mediaArr.length) {
        pState.projectComposerMedia.set(project.id, rollbackDraft.mediaArr.slice());
      }
      if (Array.isArray(rollbackDraft.mentionEntries) && rollbackDraft.mentionEntries.length) {
        const mMap = getProjectMentionMap(project.id, true);
        for (const en of rollbackDraft.mentionEntries) {
          if (en && en.token) mMap.set(en.token, en);
        }
      }
      showProjectsFloatingNotice(
        L('未能找到主输入框，消息与附件已保留在项目草稿中，请重试。', 'Composer unavailable — your draft and attachments were preserved.')
      );
    };

    if (store && typeof store.dispatch === 'function' && project && project.id) {
      try {
        store.dispatch({ type: 'newConvoResourceSelector/setMagicWorkspaceSelected', payload: false });
        store.dispatch({ type: 'newConvoResourceSelector/setPseudoProjectSelected', payload: false });
        store.dispatch({ type: 'newConvoResourceSelector/setLastSelectedProject', payload: project.id });
      } catch {}
    }
    closeProjectsView();
    if (bindings && bindings.router && typeof bindings.router.navigate === 'function') {
      try {
        bindings.router.navigate({
          to: '/',
          search: project && project.id ? { project: project.id } : {}
        });
      } catch {}
    } else {
      const newBtn = document.querySelector('[data-testid="new-conversation-button"]');
      if (newBtn) newBtn.click();
    }

    if (!submitChunks.length && !mediaList.length) return;
    let tries = 0;
    let landedAtTry = -1;
    let submitting = false;
    const trySubmit = () => {
      if (rtState.disposed || submitting) return;
      const loc = bindings && bindings.router && bindings.router.state && bindings.router.state.location;
      const atHome = !loc || loc.pathname === '/';
      const projectMatched = !loc || !project || !project.id || (loc.search && loc.search.project === project.id);
      const box = document.getElementById('antigravity.agentSidePanelInputBox');
      const readyDom = Boolean(box && (wasOnHome || box !== prevInputBox || tries >= 16));
      if (!atHome || !projectMatched || !readyDom) {
        if (++tries < 35) later(trySubmit, 70);
        else {
          restoreComposerDraftOnFailure();
          launchOpts?.onOutcome?.({ phase: 'nav_fail', error: 'composer_unavailable' });
        }
        return;
      }
      /* Give the newly mounted Home composer one extra tick so its project & workspace hooks settle */
      if (landedAtTry === -1) {
        landedAtTry = tries;
        if (typeof launchOpts?.beforeSubmit === 'function') {
          submitting = true;
          (async () => {
            try {
              await launchOpts.beforeSubmit();
            } catch {}
            if (rtState.disposed) return;
            const resumeAfterModelSettle = () => {
              if (rtState.disposed) return;
              submitting = false;
              later(trySubmit, 90);
            };
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => requestAnimationFrame(resumeAfterModelSettle));
            } else {
              later(resumeAfterModelSettle, 40);
            }
          })();
          return;
        }
        later(trySubmit, 140);
        return;
      }
      let handleSubmit = null;
      let inputBoxRef = null;
      let f = activeReactFiber(box);
      for (let d = 0; f && d < 36 && (!handleSubmit || !inputBoxRef); d++, f = f.return) {
        const mp = f.memoizedProps;
        if (!handleSubmit && mp && typeof mp.handleSubmit === 'function') {
          handleSubmit = mp.handleSubmit;
        }
        if (!inputBoxRef && mp && mp.inputBoxRef && mp.inputBoxRef.current) {
          inputBoxRef = mp.inputBoxRef.current;
        }
      }
      if (handleSubmit) {
        const scopeRes = typeof launchOpts?.scopeGuard === 'function' ? launchOpts.scopeGuard() : { ok: true };
        if (scopeRes && scopeRes.ok === false) {
          launchOpts?.onOutcome?.({ phase: 'scope_mismatch', error: scopeRes.reason || 'scope_mismatch' });
          return;
        }
        submitting = true;
        (async () => {
          let resolvedMedia = [];
          if (mediaList.length) {
            if (
              inputBoxRef &&
              typeof inputBoxRef.attachFiles === 'function' &&
              typeof inputBoxRef.getMediaAttachments === 'function'
            ) {
              try {
                if (typeof inputBoxRef.setMediaAttachments === 'function') {
                  inputBoxRef.setMediaAttachments([]);
                }
                const filesToAttach = mediaList.map((m) =>
                  typeof File === 'function' && !(m.file instanceof File)
                    ? new File([m.bytes || new Uint8Array(0)], m.name || 'pasted-image.png', {
                        type: m.mimeType || 'image/png'
                      })
                    : m.file
                );
                await inputBoxRef.attachFiles(filesToAttach);
                const deadline = Date.now() + 1500;
                while (Date.now() < deadline) {
                  const curAtt = inputBoxRef.getMediaAttachments() || [];
                  if (curAtt.length >= filesToAttach.length && curAtt.every((a) => Boolean(a && a.uri))) {
                    break;
                  }
                  await new Promise((r) => setTimeout(r, 40));
                }
                resolvedMedia = (inputBoxRef.getMediaAttachments() || []).slice();
              } catch {}
            }
            if (!resolvedMedia.length) {
              resolvedMedia = buildFallbackMediaObjects(mediaList);
            }
          }
          const clearEditor = () => {
            if (inputBoxRef && typeof inputBoxRef.setMediaAttachments === 'function') {
              try {
                inputBoxRef.setMediaAttachments([]);
                if (typeof inputBoxRef.forgetTrackedUploads === 'function') {
                  inputBoxRef.forgetTrackedUploads();
                }
              } catch {}
            }
          };
          try {
            await handleSubmit(submitChunks, resolvedMedia, clearEditor);
            launchOpts?.onOutcome?.({ phase: 'submitted' });
          } catch (err) {
            restoreComposerDraftOnFailure();
            launchOpts?.onOutcome?.({ phase: 'submit_threw', error: String(err?.message || err || 'submit_failed') });
          } finally {
            if (mediaList.length) clearEditor();
          }
        })();
        return;
      }
      if (++tries < 35) later(trySubmit, 70);
      else {
        restoreComposerDraftOnFailure();
        launchOpts?.onOutcome?.({ phase: 'nav_fail', error: 'handle_submit_unavailable' });
      }
    };
    later(trySubmit, 110);
  }

  function startNewChatInProjectById(projectId, initialPrompt = '') {
    const prompt = String(initialPrompt || '').trim();
    if (!projectId) {
      startNewChatInProject(null, prompt);
      return true;
    }
    const proj = collectNativeProjects().find((p) => p.id === projectId);
    if (!proj) return false;
    startNewChatInProject(proj, prompt);
    return true;
  }

  function syncConvProjectTopbar() {
    convTopbar.sync();
  }

  function ensureProjectsViewEl() {
    if (pState.projectsViewEl && pState.projectsViewEl.isConnected) return pState.projectsViewEl;
    const el = document.createElement('section');
    el.id = 'ag-claude-projects-view';
    el.setAttribute('data-ag-i18n-ignore', '1');
    el.setAttribute('data-open', 'false');
    el.setAttribute('aria-label', L('项目工作区', 'Projects Workspace'));
    document.body.appendChild(el);
    pState.projectsViewEl = el;
    return el;
  }

  function enterProjectWorkspace(proj) {
    if (!proj) return;
    pState.activeProjectId = proj.id;
    pState.projectChatSearchQuery = '';
    pState.pdDirtyExpanded = false;
    pState.pdExpandedCommitHash = '';
    pState.pdBreadcrumbMenuOpen = false;
    pState.projectSelectedFolderPath = '';
    renderProjectsView();
    worktreeUi.warmConvWorktreeMap(false);
    if (proj.dirPath) {
      worktreeUi.warmRepoWorktrees(proj.dirPath, { includeStats: true });
      fetchProjectWorkspaceStatus(proj.dirPath);
      suggestionsUi.loadProjectSuggestions(proj, { force: false });
    }
    if (proj.dirPath && desktopRpc.isAvailable()) {
      const prevSig = JSON.stringify(pState.projectsContextMap[proj.dirPath] || null);
      desktopRpc.project.context.read({ dirPath: proj.dirPath }).then((fresh) => {
        if (!rtState.disposed && fresh && fresh.ok) {
          pState.projectsContextMap[proj.dirPath] = fresh;
          if (rtState.projectsViewOpen && pState.activeProjectId === proj.id && JSON.stringify(fresh) !== prevSig) {
            renderProjectsView();
          }
        }
      });
    }
  }

  const detailView = createProjectDetailView(ctx, {
    formatShortHomePath,
    formatProjectTimeAgo,
    closeProjectActionMenu,
    openProjectActionMenu,
    pickAndAddFolderToProject: nativeStore.pickAndAddFolderToProject,
    removeExtraFolderFromProject: nativeStore.removeExtraFolderFromProject,
    pickAndAddFilesToProject: nativeStore.pickAndAddFilesToProject,
    addDroppedFilesToProject: nativeStore.addDroppedFilesToProject,
    removeFileFromProject: nativeStore.removeFileFromProject,
    getProjectMentionMap,
    closePdMentionMenu,
    renderPdMentionPopover: mentionsMedia.renderPdMentionPopover,
    syncPdMentionPills: mentionsMedia.syncPdMentionPills,
    getProjectMediaList: mentionsMedia.getProjectMediaList,
    extractComposerImageFiles: mentionsMedia.extractComposerImageFiles,
    stagePdComposerImageFiles: mentionsMedia.stagePdComposerImageFiles,
    syncPdMediaStrip: mentionsMedia.syncPdMediaStrip,
    movePdMentionSelection: mentionsMedia.movePdMentionSelection,
    applyPdMentionSelection: mentionsMedia.applyPdMentionSelection,
    appendDroppedMentionsToPdComposer,
    openUrlAtTextareaCaret: mentionsMedia.openUrlAtTextareaCaret,
    updatePdMentionMenuForInput: mentionsMedia.updatePdMentionMenuForInput,
    openProjectInstructionsModal,
    runProjectScheduledTask: modals.runProjectScheduledTask,
    deleteProjectScheduledTaskFromUi: modals.deleteProjectScheduledTaskFromUi,
    openProjectScheduledModal: modals.openProjectScheduledModal,
    fetchProjectWorkspaceStatus,
    bindProjectWorkspaceEvents: workspaceUi.bindProjectWorkspaceEvents,
    formatInstructionsPreview: workspaceUi.formatInstructionsPreview,
    buildTopbar: workspaceUi.buildTopbar,
    buildProjectHero: workspaceUi.buildProjectHero,
    buildWorkspacePulseSection: workspaceUi.buildWorkspacePulseSection,
    buildCockpitGovernanceCard: governanceUi.buildCockpitGovernanceCard,
    bindCockpitGovernanceEvents: governanceUi.bindCockpitGovernanceEvents,
    buildQuickActionsStrip: workspaceUi.buildQuickActionsStrip,
    buildRecentsHeader: workspaceUi.buildRecentsHeader,
    buildDetailChats: workspaceUi.buildDetailChats,
    buildDetailFiles: workspaceUi.buildDetailFiles,
    buildDetailScheduled: workspaceUi.buildDetailScheduled,
    buildFolderMenu: workspaceUi.buildFolderMenu,
    suggestionsUi,
    renderProjectsView,
    enterProjectWorkspace,
    startNewChatInProject,
    togglePdModelMenu,
    openConversationFromProject,
    showProjectsFloatingNotice,
    closeProjectsView,
  });
  const { renderProjectDetailView } = detailView;

  function renderProjectsView() {
    const el = ensureProjectsViewEl();
    const prevProjId = el.getAttribute('data-ag-pd-proj-id');
    const prevComp = prevProjId ? el.querySelector('#ag-pd-composer-input') : null;
    if (prevProjId && prevComp) {
      if (prevComp.value) pState.projectComposerDrafts.set(prevProjId, prevComp.value);
      else pState.projectComposerDrafts.delete(prevProjId);
    }
    const allProjects = collectNativeProjects();
    if (pState.activeProjectId) {
      const target = allProjects.find((p) => p.id === pState.activeProjectId);
      if (target) {
        renderProjectDetailView(el, target, allProjects);
        emitProjectsEvent('agy:projects-rendered');
        if (typeof window !== 'undefined') window.__agyMagaKernel?.markDirty?.(['composer'], false);
        return;
      }
      pState.activeProjectId = null;
    }
    el.removeAttribute('data-ag-pd-proj-id');

    const prevSearchEl = el.querySelector('#ag-proj-search-input');
    const hadSearchFocus = prevSearchEl && document.activeElement === prevSearchEl;
    const selStart = hadSearchFocus ? prevSearchEl.selectionStart : null;

    setChildren(
      el,
      buildProjectsGridView({
        allProjects,
        FEAT,
        RECENT_MORE_SVG,
        formatProjectTimeAgo,
      })
    );

    const searchInput = el.querySelector('#ag-proj-search-input');
    if (searchInput) {
      if (hadSearchFocus) {
        searchInput.focus();
        if (typeof selStart === 'number') {
          try {
            searchInput.setSelectionRange(selStart, selStart);
          } catch {}
        }
      }
      searchInput.addEventListener('input', () => {
        pState.projectsSearchQuery = searchInput.value || '';
        renderProjectsView();
      });
    }

    const sortBtn = el.querySelector('[data-ag-proj-sort]');
    if (sortBtn) {
      sortBtn.addEventListener('click', () => {
        pState.projectsSortMode =
          pState.projectsSortMode === 'recent'
            ? 'usage'
            : pState.projectsSortMode === 'usage'
              ? 'name'
              : 'recent';
        renderProjectsView();
      });
    }

    const newBtn = el.querySelector('[data-ag-proj-new]');
    if (newBtn) {
      newBtn.addEventListener('click', () => triggerNativeNewProject());
    }

    const byId = new Map(allProjects.map((p) => [p.id, p]));
    const enterProject = (proj) => enterProjectWorkspace(proj);

    el.querySelectorAll('.ag-proj-card').forEach((card) => {
      const proj = byId.get(card.getAttribute('data-ag-proj-id'));
      if (!proj) return;
      card.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-ag-proj-menu]')) return;
        closeProjectActionMenu();
        enterProject(proj);
      });
      if (!proj.isBuiltin) {
        card.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openProjectActionMenu(proj, e.clientX, e.clientY);
        });
        const moreBtn = card.querySelector('[data-ag-proj-menu]');
        if (moreBtn) {
          moreBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const r = moreBtn.getBoundingClientRect();
            openProjectActionMenu(proj, Math.max(8, Math.round(r.right - 216)), Math.round(r.bottom + 6), moreBtn);
          });
        }
      }
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !(e.target && e.target.closest && e.target.closest('[data-ag-proj-menu]'))) {
          e.preventDefault();
          closeProjectActionMenu();
          enterProject(proj);
        }
      });
    });
    emitProjectsEvent('agy:projects-rendered');
    if (typeof window !== 'undefined') window.__agyMagaKernel?.markDirty?.(['composer'], false);
  }


  const onProjectsUsageUpdated = (e) => {
    if (rtState.disposed) return;
    const next = e?.detail?.byProject;
    if (!next || typeof next !== 'object') return;
    Object.assign(pState.projectsUsageMap, next);
    if (rtState.projectsViewOpen && !pState.activeProjectId && pState.projectsSortMode === 'usage') {
      renderProjectsView();
    }
  };
  let projectsUsageListenerBound = false;

  function openProjectsView(targetProjectId) {
    if (!projectsUsageListenerBound) {
      projectsUsageListenerBound = true;
      window.addEventListener('agy:projects-usage-updated', onProjectsUsageUpdated);
    }
    rtState.projectsViewOpen = true;
    projectsOpenedPathname = String((window.location && window.location.pathname) || '');
    pState.activeProjectId = typeof targetProjectId === 'string' && targetProjectId ? targetProjectId : null;
    pState.projectChatSearchQuery = '';
    pState.projectSelectedFolderPath = '';
    pState.pdDirtyExpanded = false;
    pState.pdExpandedCommitHash = '';
    pState.pdBreadcrumbMenuOpen = false;
    convTopbar.teardown();
    ensureProjectsSidebarObserver();
    const el = ensureProjectsViewEl();
    positionProjectsOverlay();
    el.setAttribute('data-open', 'true');
    renderProjectsView();
    updateProjectsNavActiveVisual();
    const nativeProjects = collectNativeProjects();
    refreshProjectsContexts(nativeProjects);
    worktreeUi.warmConvWorktreeMap(false);
    if (pState.activeProjectId) {
      const target = nativeProjects.find((p) => p.id === pState.activeProjectId);
      if (target && target.dirPath) {
        worktreeUi.warmRepoWorktrees(target.dirPath, { includeStats: true });
        fetchProjectWorkspaceStatus(target.dirPath);
        suggestionsUi.loadProjectSuggestions(target, { force: false });
      }
    }
  }

  function toggleProjectsView() {
    if (rtState.projectsViewOpen && pState.activeProjectId) {
      pState.activeProjectId = null;
      pState.projectChatSearchQuery = '';
      pState.pdDirtyExpanded = false;
      pState.pdExpandedCommitHash = '';
      pState.pdBreadcrumbMenuOpen = false;
      pState.projectFolderDropdownOpen = false;
      pState.projectFolderSearch = '';
      pState.projectSelectedFolderPath = '';
      renderProjectsView();
    } else if (rtState.projectsViewOpen) {
      closeProjectsView();
    } else {
      openProjectsView();
    }
  }

  function refreshProjectsLanguageUi() {
    updateProjectsNavActiveVisual();
    convTopbar.sync();
    if (rtState.projectsViewOpen) renderProjectsView();
    if (pState.projectMenuState) renderProjectActionMenu();
    if (rtState.projectsModalState) {
      if (rtState.projectsModalState.kind === 'scheduled') renderProjectScheduledModal();
      else if (rtState.projectsModalState.kind === 'renameProject') renderRenameProjectModal();
      else renderProjectContextModal();
    }
  }

  function refreshProjectsViewIfOpen() {
    if (rtState.projectsViewOpen) renderProjectsView();
  }

  function teardownProjectsWorkspace(opts = {}) {
    convTopbar.teardown();
    worktreeUi.teardown();
    closeProjectsView({ forceCloseAllModals: Boolean(opts.forceCloseAllModals) });
    if (projectsUsageListenerBound) {
      window.removeEventListener('agy:projects-usage-updated', onProjectsUsageUpdated);
      projectsUsageListenerBound = false;
    }
    pState.pdCommitDetailMap = {};
    pState.pdCommitBusyKey = '';
    pState.projectsUsageMap = {};
    pState.projectMgmtSvcRef = null;
    pState.cascadeRpcSvcRef = null;
    pState.projectComposerMentions.clear();
    pState.projectComposerMedia.clear();
    pState.pdMentionCache.rulesByKey.clear();
    pState.pdMentionCache.pluginsByKey.clear();
    pState.optimisticallyDeletedProjectIds.clear();
    pState.optimisticallyArchivedProjectIds.clear();
    pState.optimisticProjectNames.clear();
    pState.projectsWorkspaceBusyDirs.clear();
    pState.projectChatSearchQuery = '';
    const btn = document.getElementById('ag-claude-projects-nav-btn');
    if (btn) btn.remove();
    if (pState.projectsViewEl) {
      pState.projectsViewEl.remove();
      pState.projectsViewEl = null;
    }
    if (pState.projectsSidebarRo) {
      try {
        pState.projectsSidebarRo.disconnect();
      } catch {}
      pState.projectsSidebarRo = null;
      pState.projectsSidebarRoTarget = null;
      pState.projectsSidebarRoTrack = null;
    }
    if (document.documentElement?.style?.getPropertyValue?.('--ag-win-top-bar') !== '') {
      document.documentElement?.style?.removeProperty?.('--ag-win-top-bar');
    }
    invalidateTopBarHeightCache();
    if (topBarListenersBound && typeof window !== 'undefined') {
      window.removeEventListener('resize', invalidateTopBarHeightCache);
      window.removeEventListener('popstate', invalidateTopBarHeightCache);
      window.visualViewport?.removeEventListener?.('resize', invalidateTopBarHeightCache);
      document?.removeEventListener?.('fullscreenchange', invalidateTopBarHeightCache);
      topBarListenersBound = false;
    }
    if (pState.projectsDocListenerBound) {
      document.removeEventListener('click', onProjectsGlobalClick, true);
      document.removeEventListener('keydown', onProjectsGlobalKeyDown, true);
      window.removeEventListener('resize', positionProjectsOverlay);
      window.removeEventListener('popstate', onProjectsNavRouteChange);
      pState.projectsDocListenerBound = false;
    }
  }

  function onProjectsNavRouteChange() {
    if (rtState.projectsViewOpen) {
      const curPath = String((window.location && window.location.pathname) || '');
      const curSearch = String((window.location && window.location.search) || '');
      if (curPath !== projectsOpenedPathname || /(?:^|[?&])settingsOpen=true(?:&|$)/i.test(curSearch)) {
        closeProjectsView();
      }
    }
    convTopbar.sync();
  }

  function syncProjectsWorkspace() {
    if (!projectsUsageListenerBound) {
      projectsUsageListenerBound = true;
      window.addEventListener('agy:projects-usage-updated', onProjectsUsageUpdated);
    }
    syncSidebarHideNativeProjects();
    syncCustomizationsEnhancement();
    if (!FEAT.projects) {
      if (rtState.projectsViewOpen || pState.projectsViewEl || pState.projectsDocListenerBound || document.getElementById('ag-claude-projects-nav-btn')) {
        teardownProjectsWorkspace();
      }
      return;
    }
    ensureTopBarCacheListeners();
    syncWinTopBarCssVar(getCachedTopMenuBarHeight());
    if (rtState.projectsViewOpen) {
      onProjectsNavRouteChange();
    }
    const allNow = collectNativeProjectStubs();
    if (!knownNativeProjectIds) {
      if (allNow.some((p) => p && !p.isBuiltin && p.id)) {
        knownNativeProjectIds = new Set(allNow.map((p) => p.id).filter(Boolean));
      }
    } else {
      for (const proj of allNow) {
        if (!proj || !proj.id || proj.isBuiltin || knownNativeProjectIds.has(proj.id)) continue;
        knownNativeProjectIds.add(proj.id);
        if (!pState.newProjectWatchCleanup && proj.dirPath && !pState.govOnboardingByProj?.[proj.dirPath]) {
          handleNewlyCreatedProject(proj, { navigateInOverlay: false });
        }
      }
    }
    convTopbar.sync();
    const autoBtn = document.querySelector('[data-testid="automations-button"]');
    if (!autoBtn || !autoBtn.parentElement) return;
    let navBtn = document.getElementById('ag-claude-projects-nav-btn');
    if (!navBtn) {
      navBtn = document.createElement('button');
      navBtn.type = 'button';
      navBtn.id = 'ag-claude-projects-nav-btn';
      navBtn.setAttribute('data-testid', 'claude-projects-nav-button');
      navBtn.setAttribute('data-ag-i18n-ignore', '1');
      navBtn.className = autoBtn.className;
      setChildren(
        navBtn,
        h('span', { className: 'shrink-0 flex items-center' }, renderIcon(SVG_CLAUDE_PROJECTS_ICON)),
        h('span', { className: 'truncate ag-proj-nav-label' }, L('项目', 'Projects'))
      );
      navBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleProjectsView();
      });
    }
    /* Keep positioned directly between Automations (`automations-button`) and Skills (`/customizations`) */
    if (navBtn.previousElementSibling !== autoBtn) {
      autoBtn.insertAdjacentElement('afterend', navBtn);
    }
    updateProjectsNavActiveVisual();
    if (!pState.projectsDocListenerBound) {
      pState.projectsDocListenerBound = true;
      document.addEventListener('click', onProjectsGlobalClick, true);
      document.addEventListener('keydown', onProjectsGlobalKeyDown, true);
      window.addEventListener('resize', positionProjectsOverlay);
      window.addEventListener('popstate', onProjectsNavRouteChange);
    }
    if (rtState.projectsViewOpen) {
      ensureProjectsSidebarObserver();
      positionProjectsOverlay();
    }
  }

  Object.assign(pHooks, {
    resolveProjectsStoreAndBindings,
    collectNativeProjects,
    decodeFileUriToPath,
    formatShortHomePath,
    formatProjectTimeAgo,
    saveProjectContextDelta,
    renderProjectsView,
    closeProjectsModal,
    showProjectsFloatingNotice,
    startNewChatInProject,
    appendDroppedMentionsToPdComposer,
    openProjectsView,
    onWorktreeMapChanged: () => {
      convTopbar.sync();
      if (rtState.projectsViewOpen) renderProjectsView();
    },
    syncConvProjectTopbar,
    buildCockpitPolicyBar: worktreeUi.buildCockpitPolicyBar,
    buildCockpitWorktreeStrip: worktreeUi.buildCockpitWorktreeStrip,
    bindCockpitWorktreeEvents: worktreeUi.bindCockpitWorktreeEvents,
    getConversationBranchBadge: worktreeUi.getConversationBranchBadge,
  });

  const handoffLaunch = createHandoffLaunchHelper({ rtState, hooks: ctx.hooks, modelApi, activeReactFiber, getActiveCascadeId, decodeFileUriToPath, resolveProjectsStoreAndBindings, collectNativeProjects, startNewChatInProject, openConversationFromProject });

  function dispose() {
    pState.projectComposerDrafts.clear();
    detailView.dispose();
    if (projectsUsageListenerBound) {
      window.removeEventListener('agy:projects-usage-updated', onProjectsUsageUpdated);
      projectsUsageListenerBound = false;
    }
    teardownProjectsWorkspace({ forceCloseAllModals: true });
    if (sharedModalEscBound) {
      document.removeEventListener('keydown', onSharedModalEscKeyDown, true);
      sharedModalEscBound = false;
    }
    const floatToast = document.getElementById('ag-projects-float-toast');
    if (floatToast) floatToast.remove();
    if (floatToastTimer) {
      clearTimeout(floatToastTimer);
      floatToastTimer = 0;
    }
    if (onboardingRetryTimer) {
      clearTimeout(onboardingRetryTimer);
      onboardingRetryTimer = 0;
    }
  }

  return {
    syncProjectsWorkspace,
    teardownProjectsWorkspace,
    appendDroppedMentionsToPdComposer,
    decodeFileUriToPath,
    formatShortHomePath,
    resolveProjectsStoreAndBindings,
    collectNativeProjects,
    openConversationFromProject,
    startNewChatInProjectById,
    syncConvProjectTopbar,
    showProjectsFloatingNotice,
    openProjectInstructionsModal,
    openProjectsView,
    closeProjectsView,
    triggerNativeNewProject,
    refreshProjectsLanguageUi,
    refreshProjectsViewIfOpen,
    ensureSharedModalEscBound,
    closeProjectsModal,
    getConversationBranchBadge: worktreeUi.getConversationBranchBadge,
    ...handoffLaunch,
    dispose,
  };
}
