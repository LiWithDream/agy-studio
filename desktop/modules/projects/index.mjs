/** Coordinates native project navigation, the Cockpit and conversation chrome. */
import {
  appendNode, elementById, eventGroup, findAll, findOne, h, nearest, pageElement, pageElements, rectOf,
  resolveFlatSidebarNavClass, setAttr, stopEvent, ATTR_ACTIVE, ATTR_AG_I18N_IGNORE, ATTR_MAGA_OWN,
  EVENT_PROJECTS_RENDERED, SEL_AUTOMATIONS_BUTTON, SEL_BUTTON_TOGGLE_AUX_SIDEBAR, SEL_SIDEBAR_ADD_PROJECT_BUTTON,
  SEL_LEXICAL_EDITOR_TRUE, SEL_SIDEBAR_NAVIGATION_ITEMS, UI_AG_CLAUDE_PROJECTS_NAV_BTN, UI_AG_CLAUDE_PROJECTS_VIEW,
} from '../../core/dom.mjs';
import { providerValues, summariesOf, trimText, visitHostFibers } from '../../core/env.mjs';
import {
  discoverComposerContextFromInputBox, findAgentHandleSubmit, getMainComposerBox, isComposerEditorEmpty,
} from '../../core/composer-dom.mjs';
import { messageChunk } from '../../core/runtime-ctx.mjs';
import { dispatchWindowCustomEvent, rpcReady } from '../../core/ui-helpers.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { isCoreProjectChat, isFreshReportChat } from '../../../studio/shared/project-hub-classifier.mjs';
import { createOverlayLayout, syncWinTopBarCssVar } from './chrome-geometry.mjs';
import { createProjectSharedContext } from './shared.mjs';
import { createProjectNativeStore } from './native-store.mjs';
import { isReadOnlyProject } from './projection.mjs';
import { createProjectWorkspaceUi, fetchProjectWorkspaceStatus, machineLabel } from './workspace-ui.mjs';
import { createConvProjectTopbar } from './conv-topbar.mjs';
import { createWorktreeUiController } from './worktree-ui.mjs';
import { createHandoffLaunchHelper, verifyResourceSelectorScope } from './handoff-launch.mjs';
import { createProjectDocModal } from './doc-editor-modal.mjs';
import { EVENT_PROJECT_REMOTE_UPDATED, createMaintenanceAutoArchiver, runMaintenanceLaunch } from '../../../studio/shared/project-remote-pr.mjs';
import { buildLockFromSelection, resolveSyncedExecutorModel } from '../session-model-lock.mjs';

const owned = { [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1' };
const toastId = 'ag-projects-float-toast';

export function createProjectsModule(rt, modelApi = rt.modelApi) {
  const ctx = createProjectSharedContext(rt, modelApi);
  const { FEAT, L, rtState, pState, pHooks, later, frame, activeReactFiber, getActiveCascadeId, setLeafText } = ctx;
  const {
    decodeFileUriToPath, formatShortHomePath, formatProjectTimeAgo, resolveProjectsStoreAndBindings,
    collectNativeProjects, closeProjectActionMenu, renderProjectActionMenu, openProjectActionMenu, renderRenameProjectModal,
  } = createProjectNativeStore(ctx);
  const overlay = createOverlayLayout(rtState, pState);
  const worktreeUi = createWorktreeUiController(ctx);
  const docModal = createProjectDocModal({
    rtState, L, closeProjectsModal, showProjectsFloatingNotice, onOpenCurationChat: openCurationChatInProject,
  });

  function openProjectDocModal(project, target, onUpdated) {
    if (!project?.dirPath || isReadOnlyProject(project)) return;
    ensureSharedModalEscBound();
    docModal.open(project, target, onUpdated);
  }

  function refreshProjectRemoteCache(dirPath, force = true) {
    if (!dirPath) return;
    if (force) delete pState.projectsRemoteStatusMap[dirPath];
    dispatchWindowCustomEvent(EVENT_PROJECT_REMOTE_UPDATED, { dirPath, force });
  }

  async function mutateChatAnnotation(cid, patch) {
    const ok = await ctx.mutateRecentConversationAnnotation(cid, patch, ctx.findSidebarBindings());
    if (ok) refreshProjectsViewIfOpen();
    else showProjectsFloatingNotice(L('无法更新对话', 'Could not update chat'));
    return ok;
  }

  const maintArchiver = createMaintenanceAutoArchiver({
    rpc: desktopRpc,
    onArchive: (cid) => mutateChatAnnotation(cid, { archived: true }),
    onRefreshRemote: (dirPath, force) => refreshProjectRemoteCache(dirPath, force),
    showNotice: showProjectsFloatingNotice,
    L,
  });

  const launchMaintenanceAction = (args = {}) => runMaintenanceLaunch({
    ...args,
    isReadOnly: isReadOnlyProject(args.project),
    modelApi,
    studioPrefs: rt.studioPrefs,
    handoffLaunch,
    resolveSyncedExecutor: resolveSyncedExecutorModel,
    buildLock: buildLockFromSelection,
    setLock: (payload) => rpcReady() && desktopRpc.studio.modelState.setLock(payload),
    trackAutoArchive: (entry) => maintArchiver.track(entry),
    showNotice: showProjectsFloatingNotice,
    L,
  });

  const workspace = createProjectWorkspaceUi(ctx, {
    openConversationFromProject, startNewChatInProject, openProjectActionMenu, formatProjectTimeAgo, formatShortHomePath,
    triggerNativeNewProject, closeProjectsView, showProjectsFloatingNotice, notifyViewChange,
    studioPrefs: () => rt.studioPrefs,
    onOpenDir: openProjectInstructionsModal,
    onOpenGuidelines: openProjectDocModal,
    onMutateChat: mutateChatAnnotation,
    onLaunchMaint: launchMaintenanceAction,
    onOpenUrl: (url) => rpcReady() && url && desktopRpc.host.url.open({ url }),
  });
  const convTopbar = createConvProjectTopbar({
    ...ctx, decodeFileUriToPath, formatShortHomePath, resolveProjectsStoreAndBindings, collectNativeProjects,
    openProjectsView, startNewChatInProject, showProjectsFloatingNotice, worktreeUi,
    getSubchatUi: () => rt.sidebarRecents?.subchatUi,
    // The conversation bar already resolves a local project and passes its path.
    fetchProjectWorkspaceStatus: (dirPath, opts) => fetchProjectWorkspaceStatus({ dirPath }, pState, opts),
  });
  const handoffLaunch = createHandoffLaunchHelper({
    rtState, setComposerText: ctx.setComposerText, modelApi, activeReactFiber, getActiveCascadeId,
    decodeFileUriToPath, resolveProjectsStoreAndBindings, collectNativeProjects, startNewChatInProject, openConversationFromProject,
  });

  let locationSource, retryAt = 0, openedPath, floatTimer, waiting = 0, latestReport;
  let observed = new Map(), lastActivity, lastHub;
  function isLocationList(value) {
    return Array.isArray(value) && value.some(loc => loc && typeof loc.id === 'string' && /^(local|rc~.+)$/.test(loc.id));
  }
  function readHostLocations(native = ctx.readSidebarControls?.()) {
    try {
      if (native?.locationsProvider) locationSource = native.locationsProvider;
      else if (native?.locations?.length) return native.locations;
      else if (Date.now() >= retryAt) {
        locationSource = null;
        visitHostFibers(320, fiber => {
          const check = dep => {
            if (!dep || typeof dep !== 'object') return false;
            if (dep.locationsProvider) { locationSource = dep.locationsProvider; return true; }
            if (isLocationList(dep.state) || isLocationList(dep.state?.locations)) { locationSource = dep; return true; }
            if (typeof dep.getState === 'function') {
              try {
                const st = dep.getState();
                if (isLocationList(st) || isLocationList(st?.locations)) { locationSource = dep; return true; }
              } catch {}
            }
            return false;
          };
          for (const value of providerValues(fiber, true)) {
            const deps = Array.isArray(value) ? [value[0], ...(Array.isArray(value[1]) ? value[1] : [])] : [value];
            for (const dep of deps) if (check(dep)) return true;
          }
          let hook = fiber.memoizedState;
          for (let i = 0; hook && i < 96; i++, hook = hook.next) {
            const val = hook.memoizedState;
            const deps = Array.isArray(val) ? [val[0], ...(Array.isArray(val[1]) ? val[1] : [])] : [val];
            for (const dep of deps) if (check(dep)) return true;
          }
        });
        retryAt = Date.now() + (locationSource ? 3000 : 500);
      }
      const state = locationSource?.getState?.() ?? locationSource?.state;
      const list = state?.locations ?? state;
      return Array.isArray(list) ? list : native?.locations || [];
    } catch {
      locationSource = null;
      return [];
    }
  }

  function updateNav() {
    const btn = elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN);
    if (!btn) return;
    setAttr(btn, ATTR_ACTIVE, rtState.projectsViewOpen);
    setAttr(btn, 'aria-current', rtState.projectsViewOpen ? 'page' : 'false');
    setLeafText(findOne(btn, '.ag-proj-nav-label'), L('项目', 'Projects'));
    const badge = findOne(btn, '.ag-proj-nav-badge');
    setLeafText(badge, waiting ? String(waiting) : '');
    setAttr(badge, 'hidden', waiting ? null : '');
    const dot = findOne(btn, '.ag-proj-nav-report-dot');
    // A cached projection can outlive the last eligible report.
    setAttr(dot, 'hidden', !waiting && isFreshReportChat(latestReport) ? null : '');
    setAttr(dot, 'title', L('项目有新汇报', 'Unread project reports'));
  }

  function updateSentinel(snapshot, controls, ready) {
    const hub = rt.studioPrefs?.get()?.projectHub;
    if (snapshot === lastActivity && hub === lastHub) return;
    lastActivity = snapshot;
    const online = new Map(), next = new Map();
    waiting = 0;
    latestReport = null;
    const nowSec = Date.now() / 1000;
    for (const machine of snapshot.machines) {
      if (!machine.online) continue;
      online.set(machine.hostId, machine);
      waiting += machine.counts.waiting;
      if (!machine.isLocal) next.set(machine.id, new Set());
    }
    const active = controls ? ctx.activeEnvironments(controls) : [];
    let peek;
    for (const kind of ['waiting', 'unread']) {
      for (const chat of snapshot.triage[kind]) {
        const machine = online.get(chat.remoteHostId);
        if (!machine || chat.offlineCache) continue;
        if (kind === 'unread') {
          if (!isFreshReportChat(chat, nowSec) || !isCoreProjectChat(chat, snapshot, hub)) continue;
          if (!latestReport || chat.lastSec > latestReport.lastSec) latestReport = chat;
        }
        if (machine.isLocal) continue;
        const key = kind + ':' + chat.id;
        next.get(machine.id).add(key);
        // Seed each host on first sight, including late discovery and reconnects.
        if (observed.get(machine.id)?.has(key) === false && active.length &&
            !active.includes('env:' + machine.id) && !rtState.projectsViewOpen &&
            (kind === 'waiting' || lastHub?.rev === hub?.rev)) {
          peek ??= { chat, machine };
        }
      }
    }
    if (!ready) return;
    observed = next;
    lastHub = hub;
    if (peek && FEAT.projects) {
      const { chat, machine } = peek;
      const label = machineLabel(machine, L) + ' · ' + (chat.projectName || chat.title);
      showProjectsFloatingNotice(label + (chat.waiting ? L(' 请求批准', ' needs approval') : L(' 有新汇报', ' has a new report')), {
        actionLabel: L('查看', 'View'), onAction: () => openProjectsView(),
      });
    }
  }

  function syncProjectActivity(state, native = ctx.readSidebarControls?.(), force = false) {
    const locations = readHostLocations(native);
    state ??= resolveProjectsStoreAndBindings().store?.getState?.();
    const snapshot = workspace.read(state, locations, force);
    updateSentinel(snapshot, native?.controls, Boolean(summariesOf(state)));
    maintArchiver.tick(snapshot, getActiveCascadeId());
    updateNav();
    if (rtState.projectsViewOpen) workspace.refresh();
    return snapshot;
  }

  function refreshProjectsViewIfOpen() {
    if (rtState.projectsViewOpen) syncProjectActivity(undefined, undefined, true);
  }

  function showProjectsFloatingNotice(msg, action) {
    if (rtState.disposed || !document.body || !msg) return;
    clearTimeout(floatTimer);
    elementById(toastId)?.remove();
    const toast = h('div', { id: toastId, role: 'status', ...owned }, msg,
      action?.onAction && h('button', {
        type: 'button', className: 'ag-proj-toast-act', 'data-ag-proj-toast-act': 'true',
        onClick() { toast.remove(); action.onAction(); },
      }, action.actionLabel));
    document.body.appendChild(toast);
    floatTimer = later(() => toast.remove(), action?.onAction ? 7000 : 4500);
  }

  async function openProjectInstructionsModal(project) {
    if (!project?.dirPath || isReadOnlyProject(project)) {
      showProjectsFloatingNotice(L('此项目为只读。', 'This project is read-only.'));
      return;
    }
    const { dirPath } = project;
    const result = rpcReady() && await desktopRpc.host.file.reveal({ dirPath, targetPath: dirPath, openFolder: true })
      .catch(() => null);
    showProjectsFloatingNotice(result?.ok ? L('已打开项目目录。', 'Opened the project folder.')
      : L('无法打开项目目录。', 'Could not open the project folder.'));
  }

  function triggerNativeNewProject() {
    const add = pageElement(SEL_SIDEBAR_ADD_PROJECT_BUTTON);
    const { store } = resolveProjectsStoreAndBindings();
    const isNew = item => !item?.disabled && (item?.type === 'NEW_PROJECT' ||
      /^(new project|create(?: new)? project|新建项目)$/i.test(trimText(item?.label || item?.title || item?.textContent)));
    for (let f = activeReactFiber(add), depth = 0; f && depth < 24; f = f.return, depth++) {
      for (const value of providerValues(f, true)) {
        if (!Array.isArray(value)) continue;
        const action = (Array.isArray(value[0]) ? value[0] : value).find(item => typeof item?.onClick === 'function' && isNew(item));
        if (action) return action.onClick();
      }
    }
    if (store?.getState?.()?.newProject && store.dispatch) {
      store.dispatch({ type: 'newProject/reset' });
      store.dispatch({ type: 'newProject/setStep', payload: 'folderSelection' });
      store.dispatch({ type: 'newProject/setIsOpen', payload: true });
    } else if (add) {
      add.click();
      later(() => [...pageElements('[data-popover-popup] button, [role="menuitem"], [role="option"]')].find(isNew)?.click(), 40);
    }
  }

  function openConversationFromProject(cid) {
    const { bindings } = resolveProjectsStoreAndBindings();
    closeProjectsView();
    if (cid) ctx.navigateSidebarConversation(cid, bindings);
  }

  // Navigate without passing a prompt to the submission path. Never overwrite a restored home draft.
  function openCurationChatInProject(project, prompt) {
    if (!project?.dirPath || isReadOnlyProject(project) || !trimText(prompt)) return;
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const router = bindings?.router;
    const previous = getMainComposerBox();
    const wasHome = router?.state?.location?.pathname === '/';
    let tries = 0;
    async function fallback() {
      try {
        await navigator.clipboard.writeText(prompt);
        showProjectsFloatingNotice(L('提示词已复制，请在目标项目新对话中粘贴', 'Prompt copied. Paste in a new chat in the target project.'));
      } catch {
        showProjectsFloatingNotice(L('无法预填或复制提示词，请检查输入框和剪贴板权限', 'Could not fill or copy. Check composer and clipboard access.'));
      }
    }
    function prefill() {
      if (rtState.disposed) return;
      const location = router?.state?.location;
      const box = getMainComposerBox();
      const editor = findOne(box, SEL_LEXICAL_EDITOR_TRUE);
      const ready = location?.pathname === '/' && (!project.id || location.search?.project === project.id) &&
        verifyResourceSelectorScope(store?.getState?.()?.newConvoResourceSelector, {
          projectId: project.id, repoRoot: project.dirPath, decodeFileUriToPath,
        }).ok;
      if (!ready || !editor || (!wasHome && box === previous && tries < 16)) {
        if (++tries < 35) return later(prefill, 70);
        return fallback();
      }
      try {
        const context = discoverComposerContextFromInputBox(box) || visitHostFibers(40,
          f => f.memoizedProps?.inputBoxRef?.current && f.memoizedProps, box, { ancestors: true });
        if (!isComposerEditorEmpty(box) || rt.inlineUndo.composerHasExistingDraft(context)) return fallback();
        if (context?.inputBoxRef?.current?.lexicalRef?.current?.getRootElement?.() === editor) {
          ctx.setComposerText(context, prompt);
          if (!isComposerEditorEmpty(box)) {
            editor.focus();
            return;
          }
        }
      } catch {}
      return fallback();
    }
    if (!startNewChatInProject(project) || !router) return fallback();
    later(prefill, 250);
  }

  // Handoff supplies its guard and completion callback in the sixth argument.
  function startNewChatInProject(project, initialPrompt = '', _mentions, _media, _draft, launch = {}) {
    if (project && isReadOnlyProject(project)) {
      launch.onOutcome?.({ phase: 'scope_mismatch', error: 'read_only' });
      return false;
    }
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const router = bindings?.router, prompt = trimText(initialPrompt);
    const inputId = 'antigravity.agentSidePanelInputBox', previous = elementById(inputId);
    const wasHome = router?.state?.location?.pathname === '/';
    if (project?.id && store?.dispatch) {
      const select = (key, payload) => store.dispatch({ type: 'newConvoResourceSelector/' + key, payload });
      select('setMagicWorkspaceSelected', false);
      select('setPseudoProjectSelected', false);
      select('setLastSelectedProject', project.id);
    }
    closeProjectsView();
    try {
      if (router?.navigate) router.navigate({ to: '/', search: project ? { project: project.id } : {} });
      else pageElement('[data-testid="new-conversation-button"]')?.click();
    } catch {
      launch.onOutcome?.({ phase: 'nav_fail', error: 'navigation_failed' });
      return false;
    }
    if (!prompt) return true;

    let tries = 0, settled = false;
    async function submit() {
      if (rtState.disposed) return;
      const location = router?.state?.location, box = elementById(inputId);
      const ready = !location || (location.pathname === '/' && (!project || location.search?.project === project.id));
      const handle = ready && box && (wasHome || box !== previous || tries >= 16) && findAgentHandleSubmit(box, 36);
      if (!handle) {
        if (++tries < 35) later(submit, 70);
        else launch.onOutcome?.({ phase: 'nav_fail', error: 'composer_unavailable' });
        return;
      }
      if (!settled) {
        settled = true;
        try { await launch.beforeSubmit?.(); } catch {}
        if (!rtState.disposed) later(submit, 140);
        return;
      }
      const scope = launch.scopeGuard?.();
      if (scope?.ok === false) return launch.onOutcome?.({ phase: 'scope_mismatch', error: scope.reason });
      try {
        await handle([messageChunk('text', prompt)], [], () => {});
        launch.onOutcome?.({ phase: 'submitted' });
      } catch (error) {
        launch.onOutcome?.({ phase: 'submit_threw', error: String(error?.message || error) });
      }
    }
    later(submit, 110);
    return true;
  }

  function startNewChatInProjectById(id, prompt = '') {
    const project = id && collectNativeProjects({ includeConversations: false }).find(p => p.id === id && !isReadOnlyProject(p));
    return id && !project ? false : startNewChatInProject(project || null, prompt);
  }

  function closeProjectsModal() {
    rtState.projectsModalState = null;
    rtState.projectsModalEl?.remove();
    rtState.projectsModalEl = null;
  }

  function notifyViewChange() {
    dispatchWindowCustomEvent(EVENT_PROJECTS_RENDERED);
    rt.scheduleSync?.(['composer'], rtState.projectsViewOpen);
  }

  const ATTR_HIDDEN_AUX = 'data-ag-projects-hidden-aux';
  function isSafeAuxContainer(el, maxW, maxH) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (findOne(el, '[data-testid="sidebar-toggle"], [data-testid="aux-pane-split"], [data-testid^="window-control"], ' +
      '[aria-label*="Minimize" i], [aria-label*="Maximize" i], [aria-label*="Close" i], ' +
      '[aria-label*="最小化"], [aria-label*="最大化"], [aria-label*="关闭窗口"]')) return false;
    const r = rectOf(el);
    return r.width <= maxW && r.height <= maxH;
  }

  function findTopRightAuxControlHost() {
    const btn = pageElement(SEL_BUTTON_TOGGLE_AUX_SIDEBAR);
    const parent = btn?.parentElement;
    let el = parent;
    for (let i = 0; el && i < 3; i++, el = el.parentElement) {
      if (el.classList.contains('absolute') && el.classList.contains('right-0') &&
        el.classList.contains('z-50') && isSafeAuxContainer(el, 180, 64)) return el;
    }
    if (parent && findAll(parent, 'button').length <= 3 && isSafeAuxContainer(parent, 140, 56)) return parent;
    return btn;
  }

  function syncTopRightAuxControlsHidden(hidden) {
    setAttr(document.documentElement, 'data-ag-projects-open', hidden ? 'true' : null);
    const target = hidden ? findTopRightAuxControlHost() : null;
    for (const el of pageElements(`[${ATTR_HIDDEN_AUX}="1"]`)) {
      if (el !== target) setAttr(el, ATTR_HIDDEN_AUX, null);
    }
    if (target) setAttr(target, ATTR_HIDDEN_AUX, '1');
  }

  function closeProjectsView({ forceCloseAllModals = false } = {}) {
    closeProjectActionMenu();
    if (forceCloseAllModals || !['addSkill', 'addAgent'].includes(rtState.projectsModalState?.kind)) closeProjectsModal();
    workspace.reset();
    if (!rtState.projectsViewOpen) return;
    rtState.projectsViewOpen = false;
    syncTopRightAuxControlsHidden(false);
    setAttr(pState.projectsViewEl, 'data-open', false);
    pState.projectsViewEl?.remove();
    pState.projectsViewEl = null;
    updateNav();
    notifyViewChange();
    if (!rtState.disposed) convTopbar.sync();
  }

  function openProjectsView(projectId) {
    closeProjectActionMenu();
    rtState.projectsViewOpen = true;
    syncTopRightAuxControlsHidden(true);
    openedPath = window.location.pathname;
    convTopbar.teardown();
    const root = pState.projectsViewEl ??= h('section', { id: UI_AG_CLAUDE_PROJECTS_VIEW, ...owned });
    setAttr(root, 'data-open', true);
    if (!root.isConnected) document.body.appendChild(root);
    setAttr(root, 'aria-label', L('项目', 'Projects'));
    overlay.ensureProjectsSidebarObserver();
    overlay.positionProjectsOverlay();
    workspace.mount(root, projectId);
    syncProjectActivity(undefined, undefined, true);
    ctx.scheduleSidebarSync?.();
  }

  function onEscape(e) {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (pState.projectMenuState) closeProjectActionMenu();
    else if (rtState.projectsModalEl?.isConnected) closeProjectsModal();
    else if (rtState.projectsViewOpen && !rtState.quotaPopoverOpen &&
      !pageElement('[role="dialog"]:not([aria-hidden="true"]), [role="menu"], [data-popover-popup], [data-ag-recent-rename-input]')) {
      if (!workspace.escape()) closeProjectsView();
    }
    else return;
    stopEvent(e);
  }

  function onClick(e) {
    if (!rtState.projectsViewOpen) return;
    if (nearest(e.target, '[data-testid="sidebar-toggle"]')) {
      frame(overlay.positionProjectsOverlay);
      later(overlay.positionProjectsOverlay, 320);
    } else if (nearest(e.target, 'a[href="/"], a[href="/customizations"], [data-testid="new-conversation-button"], ' +
      '[data-testid="automations-button"], [data-testid="settings-button"], [data-testid="conversation-row-sidebar"]')) closeProjectsView();
  }

  function onRoute() {
    if (rtState.projectsViewOpen && (window.location.pathname !== openedPath || /[?&]settingsOpen=true/.test(window.location.search))) {
      closeProjectsView();
    }
    convTopbar.sync();
  }

  const escapeEvents = eventGroup(() => [[document, 'keydown', onEscape, true]]);
  const ensureSharedModalEscBound = escapeEvents.start;
  const viewEvents = eventGroup(() => [
    [document, 'click', onClick, true], [window, 'resize', overlay.positionProjectsOverlay], [window, 'popstate', onRoute],
  ]);

  function syncProjectsWorkspace() {
    ctx.syncCustomizationsEnhancement();
    if (!FEAT.projects) {
      if (rtState.projectsViewOpen || elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN)) teardownProjectsWorkspace();
      return;
    }
    ensureSharedModalEscBound();
    viewEvents.start();
    overlay.ensureTopBarCacheListeners();
    syncWinTopBarCssVar(overlay.getCachedTopMenuBarHeight());
    onRoute();
    const auto = pageElement(SEL_AUTOMATIONS_BUTTON);
    const navList = pageElement(SEL_SIDEBAR_NAVIGATION_ITEMS);
    const parent = auto?.parentElement || navList;
    if (parent) {
      const nextCls = resolveFlatSidebarNavClass(parent, auto);
      const nav = elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN) || h('button', {
        id: UI_AG_CLAUDE_PROJECTS_NAV_BTN, type: 'button', className: nextCls, ...owned,
        'data-testid': 'claude-projects-nav-button',
        onClick(e) { stopEvent(e); if (rtState.projectsViewOpen) closeProjectsView(); else openProjectsView(); },
      }, ctx.ICONS.SVG_CLAUDE_PROJECTS_ICON(), h('span', { className: 'truncate ag-proj-nav-label' }),
      h('span', { className: 'ag-proj-nav-badge', hidden: true }),
      h('span', { className: 'ag-proj-nav-report-dot', hidden: true }));
      if (nav.className !== nextCls) nav.className = nextCls;
      const wasFocused = typeof document === 'object' && document.activeElement === nav;
      let moved = false;
      if (auto && auto.parentElement === parent) {
        if (nav.parentElement !== parent || nav.previousElementSibling !== auto) {
          auto.insertAdjacentElement('afterend', nav);
          moved = true;
        }
      } else {
        const newBtn = findOne(parent, '[data-testid="new-conversation-button"]');
        if (newBtn && newBtn.parentElement === parent) {
          if (nav.parentElement !== parent || nav.previousElementSibling !== newBtn) {
            newBtn.insertAdjacentElement('afterend', nav);
            moved = true;
          }
        } else {
          let anchor = findOne(parent, '[data-testid="plugins-button"], a[href^="/customizations"], #agy-studio-sidebar-entry');
          while (anchor && anchor.parentElement && anchor.parentElement !== parent) anchor = anchor.parentElement;
          if (anchor && anchor.parentElement === parent) {
            if (nav.parentElement !== parent || nav.nextElementSibling !== anchor) {
              anchor.insertAdjacentElement('beforebegin', nav);
              moved = true;
            }
          } else if (nav.parentElement !== parent) {
            appendNode(parent, nav);
            moved = true;
          }
        }
      }
      if (wasFocused && moved && document.activeElement !== nav) {
        try { nav.focus({ preventScroll: true }); } catch {}
      }
    }
    if (rtState.projectsViewOpen) {
      syncTopRightAuxControlsHidden(true);
      overlay.ensureProjectsSidebarObserver();
      overlay.positionProjectsOverlay();
    }
    syncProjectActivity();
  }

  function refreshProjectsLanguageUi() {
    updateNav();
    convTopbar.sync();
    if (rtState.projectsViewOpen) {
      workspace.mount(pState.projectsViewEl, null, true);
      refreshProjectsViewIfOpen();
    }
    if (pState.projectMenuState) renderProjectActionMenu();
    if (rtState.projectsModalState?.kind === 'renameProject') renderRenameProjectModal();
  }

  function teardownProjectsWorkspace(opts = {}) {
    if (!rtState.projectsViewOpen) syncTopRightAuxControlsHidden(false);
    closeProjectsView(opts);
    convTopbar.teardown();
    worktreeUi.teardown();
    viewEvents.stop();
    elementById(UI_AG_CLAUDE_PROJECTS_NAV_BTN)?.remove();
    overlay.disposeOverlay();
    pState.projectMgmtSvcRef = locationSource = null;
    observed.clear();
    lastActivity = lastHub = null;
    clearTimeout(floatTimer);
    elementById(toastId)?.remove();
    pState.optimisticallyDeletedProjectIds.clear();
    pState.optimisticallyArchivedProjectIds.clear();
    pState.optimisticProjectNames.clear();
    pState.optimisticEpoch = (pState.optimisticEpoch || 0) + 1;
  }

  const syncConvProjectTopbar = () => convTopbar.sync();
  Object.assign(pHooks, {
    resolveProjectsStoreAndBindings, formatShortHomePath, showProjectsFloatingNotice, closeProjectsModal,
    renderProjectsView: refreshProjectsViewIfOpen, onWorktreeMapChanged: syncConvProjectTopbar,
  });

  function dispose() {
    teardownProjectsWorkspace({ forceCloseAllModals: true });
    escapeEvents.stop();
  }

  return {
    syncProjectsWorkspace, teardownProjectsWorkspace,
    decodeFileUriToPath, formatShortHomePath, resolveProjectsStoreAndBindings, collectNativeProjects,
    openConversationFromProject, startNewChatInProjectById, syncConvProjectTopbar, showProjectsFloatingNotice,
    openProjectDocModal, openCurationChatInProject, openProjectInstructionsModal, openProjectsView, closeProjectsView,
    triggerNativeNewProject, refreshProjectsLanguageUi,
    refreshProjectsViewIfOpen, ensureSharedModalEscBound, closeProjectsModal, syncProjectActivity,
    loadConvWorktreeMap: worktreeUi.loadConvWorktreeMap, getConversationBranchBadge: worktreeUi.getConversationBranchBadge,
    ...handoffLaunch, dispose,
  };
}
