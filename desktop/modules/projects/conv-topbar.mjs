/** Project breadcrumb and quick actions for conversations and project drafts. The switcher mounts on document.body to avoid titlebar clipping. */
import {
  consumeAction, appendNode, bindEvent, dropAttr, elementById, findAll, findOne, nearest, newElement, pageElement,
  pageElements, readAttr, rectOf, stopEvent, unbindEvent, writeAttr, actionButton, classDiv, classSpan,
  ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED, ATTR_ARIA_LABEL, ATTR_MAGA_OWN, EVENT_OPEN_VERIFY_LAND_MENU,
  EVENT_VERIFY_LAND_STATUS, UI_AG_CPB_MENU_SEP, h, setChildren, strokeSvg, iconChevronDown16,
} from '../../core/dom.mjs';
import { rpcReady } from '../../core/ui-helpers.mjs';
import { asList, asText, hasWindow, isArray, isCallable, isString, trimText, summaryGet } from '../../core/env.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { conversationProjectId, conversationWorkspaceUris } from '../../core/runtime-ctx.mjs';

const ATTR_MAGA_HIDE_NATIVE_PROJ_CRUMB = 'data-maga-hide-native-proj-crumb';
const SEL_CONTENTEDITABLE_TRUE_TEXTAREA_INPUT = '[contenteditable="true"], textarea, input';
const SEL_MAGA_HIDE_NATIVE_PROJ_CRUMB = '[data-maga-hide-native-proj-crumb]';

const BAR_ID = 'agy-conv-project-bar', MENU_ID = 'agy-conv-project-menu';

const iconCpbFolder = (doc) =>
  strokeSvg(13, ['M2 4.3a1.1 1.1 0 0 1 1.1-1.1h3.2l1.2 1.3h5.4A1.1 1.1 0 0 1 14 5.6v6.1a1.1 1.1 0 0 1-1.1 1.1H3.1A1.1 1.1 0 0 1 2 11.7V4.3z'], { 'stroke-width': '1.45' }, '0 0 16 16', doc);
const iconCpbGlobe = (doc) =>
  strokeSvg(13, [['circle', { cx: 8, cy: 8, r: 5.8 }], 'M2.4 8h11.2M8 2.2c1.7 1.6 2.6 3.6 2.6 5.8S9.7 12.2 8 13.8C6.3 12.2 5.4 10.2 5.4 8S6.3 3.8 8 2.2z'], { 'stroke-width': '1.4' }, '0 0 16 16', doc);
const iconCpbBranch = (doc) =>
  strokeSvg(11.5, [['circle', { cx: 5, cy: 4.2, r: 1.7 }], ['circle', { cx: 5, cy: 11.8, r: 1.7 }], ['circle', { cx: 11.5, cy: 6.2, r: 1.7 }], 'M5 5.9v4.2M11.5 7.9c0 2-1.5 2.4-3.8 2.4H6.7'], { 'stroke-width': '1.5' }, '0 0 16 16', doc);
const iconCpbChevron = (doc) => iconChevronDown16(11, '1.7', {}, doc);
const iconCpbPlus = (doc) =>
  strokeSvg(12, ['M8 3.3v9.4M3.3 8h9.4'], { 'stroke-width': '1.65', 'stroke-linejoin': null }, '0 0 16 16', doc);
const iconCpbCheck = (doc) => strokeSvg(12, ['M3.2 8.4l3.1 3.1 6.5-6.8'], { 'stroke-width': '1.8' }, '0 0 16 16', doc);

function safeDecodeSegment(raw) { try { return decodeURIComponent(raw); } catch { return raw; } }

export function createConvProjectTopbar(ctx) {
  const {
    FEAT, L, FILE_MANAGER_ZH, FILE_MANAGER_EN, rtState, pState, later, getActiveCascadeId, decodeFileUriToPath, formatShortHomePath, resolveProjectsStoreAndBindings, collectNativeProjects, openProjectsView,
    startNewChatInProject, showProjectsFloatingNotice, worktreeUi, governanceUi, fetchProjectWorkspaceStatus, getSubchatUi, navigateSidebarConversation,
  } = ctx;
  let menuOpen = false, menuDocBound = false, lastSig = '';
  let lastTopbarCid = '';
  const warmedDirs = new Set(), warmedGovDirs = new Set();
  let verifyListenersBound = false;

  function onVerifyLandStatusChange() {
    if (rtState.disposed) return;
    lastSig = '';
    sync();
  }

  function onOpenVerifyLandMenu() {
    if (rtState.disposed) return;
    sync();
    const resolved = resolveActiveConversationProject();
    if (!resolved?.project?.dirPath || !worktreeUi) return;
    const btn = pageElement(`#${BAR_ID} .ag-cpb-git[data-ag-cpb-act="open-wt-menu"]`);
    if (!btn) return;
    closeMenu();
    worktreeUi.openTopbarWorktreeMenu(btn, {
      project: resolved.project, curCid: resolved.curCid, keepOpen: true,
      onAfterChange: () => { lastSig = ''; sync(); },
    });
  }

  if (hasWindow() && isCallable(window.addEventListener)) {
    bindEvent(window, EVENT_VERIFY_LAND_STATUS, onVerifyLandStatusChange);
    bindEvent(window, EVENT_OPEN_VERIFY_LAND_MENU, onOpenVerifyLandMenu);
    verifyListenersBound = true;
  }

  function findTitlebarMountSlot() {
    const announceSlot = pageElement('[data-testid="titlebar-service-announcement-slot"]');
    if (announceSlot && announceSlot.parentElement) {
      const prev = announceSlot.previousElementSibling;
      if (prev && prev.tagName === 'DIV') return prev;
      return announceSlot.parentElement;
    }
    const toolbar = pageElement('[data-testid="pane-titlebar-toolbar"]');
    if (toolbar && toolbar.parentElement) {
      const first = toolbar.parentElement.firstElementChild;
      if (first && first !== toolbar && first.tagName === 'DIV') return first;
      return toolbar.parentElement;
    }
    const tb = pageElement('[class*="@container/titlebar"]');
    if (tb) {
      const first = tb.firstElementChild;
      if (first && first.tagName === 'DIV') return first;
      return tb;
    }
    return null;
  }

  function resolveCurrentLocation(bindings) {
    const rLoc = bindings?.router?.state?.location;
    const winPathname = hasWindow() && window.location ? asText(window.location.pathname) : '';
    const winSearch = hasWindow() && window.location ? asText(window.location.search) : '';
    const pathname = rLoc && isString(rLoc.pathname) && rLoc.pathname ? rLoc.pathname : winPathname || '/';
    let urlPid = '';
    if (rLoc && rLoc.search && typeof rLoc.search === 'object' && isString(rLoc.search.project)) {
      urlPid = rLoc.search.project;
    }
    if (!urlPid && rLoc && isString(rLoc.searchStr) && rLoc.searchStr) {
      try { urlPid = new URLSearchParams(rLoc.searchStr).get('project') || ''; } catch {}
    }
    if (!urlPid && winSearch) { try { urlPid = new URLSearchParams(winSearch).get('project') || ''; } catch {} }
    const settingsOpen = /(?:^|[?&])settingsOpen=true(?:&|$)/i.test(winSearch);
    return { pathname, urlPid, settingsOpen };
  }

  function resolveActiveConversationProject() {
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const { pathname, urlPid, settingsOpen } = resolveCurrentLocation(bindings);
    if (settingsOpen) return null;
    const hasRouterLoc = Boolean(bindings?.router?.state?.location);
    const routeCidMatch = pathname.match(/^\/c\/([^/?#]+)/);
    const curCid = routeCidMatch
      ? safeDecodeSegment(routeCidMatch[1])
      : hasRouterLoc && (pathname === '/' || pathname === '') ? '' : getActiveCascadeId() || '';
    const isConvRoute = pathname.startsWith('/c/') || Boolean(curCid && !hasRouterLoc && pathname === '/');
    const isHomeRoute = pathname === '/' || pathname === '';
    if (!isConvRoute && !isHomeRoute) return null;
    if (/^rc~/i.test(curCid)) return null;
    const allProjects = collectNativeProjects({ includeConversations: false }).filter(p => !p.isRemoteHost);
    if (!allProjects.length) return null;
    const state = isCallable(store?.getState) ? store.getState() : null;
    const sum = summaryGet(state, curCid);
    const norm = (p) => asText(p).replace(/\/+$/, '').toLowerCase();
    const pid = sum ? conversationProjectId(state, curCid, sum) : isHomeRoute ? urlPid : '';
    let project = pid && pid !== 'outside-of-project' ? allProjects.find((p) => p.id === pid) || null : null;
    if (!project && sum) {
      for (const rawUri of conversationWorkspaceUris(sum)) {
        if (!isString(rawUri) || !rawUri.trim()) continue;
        const decoded = decodeFileUriToPath(rawUri).replace(/\/+$/, '');
        if (!decoded) continue;
        project = allProjects.find((p) => p.dirPath && norm(p.dirPath) === norm(decoded)) || null;
        if (project) break;
      }
    }
    if (!project) return null;
    const isDraft = !curCid && Boolean(urlPid && urlPid === project.id);
    return { project, allProjects, curCid, isDraft };
  }

  function closeMenu() {
    menuOpen = false;
    const menu = elementById(MENU_ID);
    if (menu) menu.remove();
    const sw = pageElement(`#${BAR_ID} [data-ag-cpb-act="toggle-menu"]`);
    if (sw) writeAttr(sw, ATTR_ARIA_EXPANDED, 'false');
    if (menuDocBound) {
      unbindEvent(document, 'mousedown', onDocMouseDown, true);
      unbindEvent(document, 'keydown', onDocKeyDown, true);
      unbindEvent(window, 'resize', closeMenu);
      menuDocBound = false;
    }
  }

  function onDocMouseDown(ev) {
    const t = ev && ev.target;
    if (nearest(t, `#${MENU_ID}, #${BAR_ID} [data-ag-cpb-act="toggle-menu"]`)) return;
    closeMenu();
  }

  function onDocKeyDown(ev) { if (ev && ev.key === 'Escape') { stopEvent(ev); closeMenu(); } }

  function renderSwitcherMenu(activeProject, allProjects) {
    const anchor = pageElement(`#${BAR_ID} .ag-cpb-proj-capsule`);
    if (!anchor || !document.body) { closeMenu(); return; }
    let menu = elementById(MENU_ID);
    if (!menu) {
      menu = newElement('div', { id: MENU_ID, [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1', 'role': 'menu' });
      bindEvent(menu, 'click', (ev) => {
        const newInBtn = consumeAction(ev, '[data-ag-cpb-new-in-proj]');
        if (newInBtn) {
          const pid = readAttr(newInBtn, 'data-ag-cpb-new-in-proj');
          const target = collectNativeProjects({ includeConversations: false }).find((p) => p.id === pid);
          closeMenu();
          if (target && !target.isRemoteHost) focusOrStartNewChat(target);
          return;
        }
        const pickBtn = consumeAction(ev, '[data-ag-cpb-pick-proj]');
        if (pickBtn) {
          const pid = readAttr(pickBtn, 'data-ag-cpb-pick-proj');
          closeMenu();
          if (pid) openProjectsView(pid);
          return;
        }
        if (consumeAction(ev, '[data-ag-cpb-menu-all]')) {
          closeMenu();
          openProjectsView(null);
        }
      });
      appendNode(document.body, menu);
    }
    const menuProjects = collectNativeProjects({ includeConversations: true }).filter(p => !p.isRemoteHost);
    const doc = menu.ownerDocument || document;
    setChildren(
      menu,
      classDiv(h, 'ag-cpb-menu-hdr', doc, L('跳转项目工作区', 'Switch project workspace')),
      classDiv(h, 'ag-cpb-menu-list', doc,
        menuProjects.map((p) => {
          const isCur = p.id === activeProject.id, cnt = isArray(p.chats) ? p.chats.length : 0;
          return h(
            'div',
            { doc, className: 'ag-cpb-menu-row', ...(isCur ? { 'data-current': 'true' } : {}) },
            actionButton(h, { doc, className: 'ag-cpb-menu-main', 'data-ag-cpb-pick-proj': p.id, role: 'menuitem' },
              classSpan(h, 'ag-cpb-menu-ico', doc, p.isRemote ? iconCpbGlobe(doc) : iconCpbFolder(doc)),
              classSpan(h, 'ag-cpb-menu-name', doc, p.name),
              cnt > 0 && classSpan(h, 'ag-cpb-menu-cnt', doc, String(cnt)),
              isCur && classSpan(h, 'ag-cpb-menu-check', doc, iconCpbCheck(doc))
            ),
            h(
              'button',
              {
                doc, type: 'button', className: 'ag-cpb-menu-new', 'data-ag-cpb-new-in-proj': p.id,
                title: L(`在「${p.name}」中新建对话`, `New chat in ${p.name}`),
                'aria-label': L('在此项目新建对话', 'New chat in project'),
              },
              iconCpbPlus(doc)
            )
          );
        })
      ),
      classDiv(h, UI_AG_CPB_MENU_SEP, doc),
      actionButton(h, { doc, className: 'ag-cpb-menu-footer', 'data-ag-cpb-menu-all': 'true' },
        L('查看全部项目…', 'View all projects…')
      )
    );
    const r = rectOf(anchor), vw = window.innerWidth || 1200;
    const left = Math.min(Math.max(8, r.left), Math.max(8, vw - 252));
    const top = Math.max(38, Math.round(r.bottom + 6));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${top}px`;
    if (!menuDocBound) {
      bindEvent(document, 'mousedown', onDocMouseDown, true);
      bindEvent(document, 'keydown', onDocKeyDown, true);
      bindEvent(window, 'resize', closeMenu);
      menuDocBound = true;
    }
  }

  function focusOrStartNewChat(project) {
    if (!project) return;
    const resolved = resolveActiveConversationProject();
    if (resolved && resolved.isDraft && resolved.project.id === project.id) {
      const box = elementById('antigravity.agentSidePanelInputBox');
      const editable = box && (findOne(box, SEL_CONTENTEDITABLE_TRUE_TEXTAREA_INPUT) || box);
      if (isCallable(editable?.focus)) editable.focus();
      return;
    }
    startNewChatInProject(project);
    later(() => {
      const box = elementById('antigravity.agentSidePanelInputBox');
      const editable = box && (findOne(box, SEL_CONTENTEDITABLE_TRUE_TEXTAREA_INPUT) || box);
      if (isCallable(editable?.focus)) editable.focus();
    }, 180);
  }

  function maybeWarmProjectContext(dirPath) {
    if (!dirPath || warmedDirs.has(dirPath) || pState.projectsContextMap[dirPath]) return;
    if (!rpcReady()) return;
    warmedDirs.add(dirPath);
    desktopRpc.project.context .read({ dirPath }, { timeoutMs: 6000 })
      .then((res) => {
        if (rtState.disposed) return;
        if (!res || !res.ok) { warmedDirs.delete(dirPath); return; }
        pState.projectsContextMap[dirPath] = res;
        lastSig = '';
        sync();
      });
  }

  function maybeWarmGovernanceStatus(dirPath) {
    if (!dirPath || warmedGovDirs.has(dirPath) || pState.pdWorkflowPolicyByProj?.[dirPath]) return;
    if (!isCallable(fetchProjectWorkspaceStatus) || !rpcReady()) return;
    warmedGovDirs.add(dirPath);
    Promise.resolve(fetchProjectWorkspaceStatus(dirPath))
      .then((res) => {
        if (rtState.disposed) return;
        if (res && res.ok) {
          lastSig = '';
          sync();
          return;
        }
        const onboardTs = Number(pState.govOnboardingByProj?.[dirPath] || 0);
        if (onboardTs > 0 && Date.now() - onboardTs < 15000) {
          later(() => {
            if (rtState.disposed || pState.pdWorkflowPolicyByProj?.[dirPath]) return;
            Promise.resolve(fetchProjectWorkspaceStatus(dirPath, { force: true }))
              .then((retryRes) => { if (!rtState.disposed && retryRes?.ok) { lastSig = ''; sync(); } })
              .catch(() => {});
          }, 1500);
        } else { warmedGovDirs.delete(dirPath); }
      })
      .catch(() => { warmedGovDirs.delete(dirPath); });
  }

  function clearHiddenNativeProjCrumbs() {
    pageElements(SEL_MAGA_HIDE_NATIVE_PROJ_CRUMB).forEach((el) => { dropAttr(el, ATTR_MAGA_HIDE_NATIVE_PROJ_CRUMB); });
  }

  function syncNativeBreadcrumbDedup(slot) {
    let hasNativeConvCrumb = false;
    const nav = slot && findOne(slot, 'nav[aria-label="Breadcrumb"]');
    const desiredHide = new Set();
    if (nav) {
      const items = findAll(nav, 'ol > li');
      for (const li of items) {
        const isProjSeg = Boolean(findOne(li, 'a[href*="project="], [aria-label^="Project:"], [aria-label^="项目"]'));
        if (isProjSeg) { desiredHide.add(li); } else { hasNativeConvCrumb = true; }
      }
    }
    pageElements(SEL_MAGA_HIDE_NATIVE_PROJ_CRUMB).forEach((el) => {
      if (!desiredHide.has(el)) dropAttr(el, ATTR_MAGA_HIDE_NATIVE_PROJ_CRUMB);
    });
    for (const li of desiredHide) {
      if (readAttr(li, ATTR_MAGA_HIDE_NATIVE_PROJ_CRUMB) !== '1') { writeAttr(li, ATTR_MAGA_HIDE_NATIVE_PROJ_CRUMB, '1'); }
    }
    return hasNativeConvCrumb;
  }

  function removeBar() {
    closeMenu();
    worktreeUi?.closeWorktreeMenu?.();
    getSubchatUi?.()?.closeMenu?.();
    clearHiddenNativeProjCrumbs();
    lastSig = '';
    lastTopbarCid = '';
    const el = elementById(BAR_ID);
    if (el) el.remove();
  }

  function handleBarClick(ev) {
    const btn = nearest(ev.target, '[data-ag-cpb-act]');
    if (!btn) return;
    stopEvent(ev);
    const act = readAttr(btn, 'data-ag-cpb-act'), resolved = resolveActiveConversationProject();
    if (!resolved || !resolved.project) return;
    const { project, allProjects, curCid } = resolved;
    if (act === 'open-project' || act === 'open-governance') {
      closeMenu();
      worktreeUi?.closeWorktreeMenu?.();
      openProjectsView(project.id);
      return;
    }
    if (act === 'toggle-menu') {
      worktreeUi?.closeWorktreeMenu?.();
      if (menuOpen) { closeMenu(); } else {
        menuOpen = true;
        writeAttr(btn, ATTR_ARIA_EXPANDED, 'true');
        renderSwitcherMenu(project, allProjects);
      }
      return;
    }
    if (act === 'subchat-parent' || act === 'subchat-menu') {
      const subchatUi = getSubchatUi?.();
      if (!subchatUi || !curCid) return;
      closeMenu(); worktreeUi?.closeWorktreeMenu?.();
      if (act === 'subchat-parent') {
        const pid = subchatUi.getParentId?.(curCid);
        if (pid) { subchatUi.closeMenu?.(); navigateSidebarConversation?.(pid, resolveProjectsStoreAndBindings().bindings); }
      } else {
        subchatUi.openMenu(rectOf(btn), { mode: 'manage', curCid, parentCid: subchatUi.getParentId?.(curCid) || curCid, projectId: project.id });
      }
      return;
    }
    if (act === 'new-chat') {
      closeMenu();
      worktreeUi?.closeWorktreeMenu?.();
      focusOrStartNewChat(project);
      return;
    }
    if (act === 'open-wt-menu') {
      closeMenu();
      if (project.dirPath && worktreeUi) {
        worktreeUi.openTopbarWorktreeMenu(btn, { project, curCid, onAfterChange: () => { lastSig = ''; sync(); } });
        return;
      }
    }
    if (act === 'open-repo' || act === 'open-wt-menu') {
      closeMenu();
      worktreeUi?.closeWorktreeMenu?.();
      const ctxData = project.dirPath ? pState.projectsContextMap[project.dirPath] : null;
      const wsData = project.dirPath ? pState.projectsWorkspaceStatusMap[project.dirPath] : null;
      const remoteUrl = (wsData && wsData.remoteUrl) || (ctxData && ctxData.remoteUrl) || project.remoteUrl || '';
      if (!project.dirPath && remoteUrl && rpcReady()) { desktopRpc.host.url.open({ url: remoteUrl }); } else if (project.dirPath && rpcReady()) {
        const wtDisplay = worktreeUi ? worktreeUi.resolveConvWorktreeDisplay(project.dirPath, curCid) : null;
        const targetDir = (wtDisplay && wtDisplay.worktreePath) || project.dirPath;
        desktopRpc.host.file.reveal( { targetPath: targetDir, dirPath: project.dirPath, openFolder: true }, { timeoutMs: 5000 } );
      }
    }
  }

  function handleBarContextMenu(ev) {
    const repoBtn = nearest(ev.target, '[data-ag-cpb-act="open-repo"], [data-ag-cpb-act="open-wt-menu"]');
    if (!repoBtn) return;
    const resolved = resolveActiveConversationProject();
    if (!resolved || !resolved.project) return;
    const { project, curCid } = resolved;
    const wtDisplay = project.dirPath && worktreeUi ? worktreeUi.resolveConvWorktreeDisplay(project.dirPath, curCid) : null;
    const copyVal = (wtDisplay && wtDisplay.worktreePath) || project.dirPath || project.remoteUrl || '';
    if (!copyVal || !navigator.clipboard || !isCallable(navigator.clipboard.writeText)) return;
    stopEvent(ev);
    const notice = project.dirPath ? L('已复制工作树路径', 'Worktree path copied') : L('已复制仓库链接', 'Repository URL copied');
    navigator.clipboard.writeText(copyVal).then(() => showProjectsFloatingNotice(notice), () => {});
  }

  function sync() {
    if (rtState.disposed || !FEAT.projects || rtState.projectsViewOpen) { removeBar(); return; }
    const slot = findTitlebarMountSlot();
    if (!slot) { removeBar(); return; }
    const resolved = resolveActiveConversationProject();
    if (!resolved || !resolved.project) { removeBar(); return; }
    const { project, allProjects, curCid, isDraft } = resolved;
    if (curCid !== lastTopbarCid) {
      lastTopbarCid = curCid;
      closeMenu();
      worktreeUi?.closeWorktreeMenu?.();
      getSubchatUi?.()?.closeMenu?.();
    }
    if (project.dirPath) { maybeWarmProjectContext(project.dirPath); maybeWarmGovernanceStatus(project.dirPath); }
    const ctxData = project.dirPath ? pState.projectsContextMap[project.dirPath] : null;
    const wsData = project.dirPath ? pState.projectsWorkspaceStatusMap[project.dirPath] : null;
    const wtDisplay = project.dirPath && worktreeUi ? worktreeUi.resolveConvWorktreeDisplay(project.dirPath, curCid) : null;
    const branch = trimText((wtDisplay && wtDisplay.branch) || (wsData && wsData.branch) || (ctxData && ctxData.gitBranch));
    const effectiveDirPath = (wtDisplay && wtDisplay.worktreePath) || project.dirPath || '';
    const remoteLabel = trimText((wsData && wsData.remoteLabel) || (ctxData && ctxData.remoteLabel) || project.remoteLabel);
    const gitBadgeText = branch || (!project.dirPath && remoteLabel ? remoteLabel : '');
    const govChip = governanceUi?.getTopbarGovernanceChipState?.(project) || { show: false, sig: '0' };
    const hasNativeConvCrumb = syncNativeBreadcrumbDedup(slot);
    let bar = elementById(BAR_ID);
    if (!bar || bar.parentElement !== slot) {
      if (bar) bar.remove();
      bar = newElement('nav', { id: BAR_ID, [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1' });
      writeAttr(bar, ATTR_ARIA_LABEL, L('当前对话所属项目', 'Conversation project'));
      bindEvent(bar, 'click', handleBarClick);
      bindEvent(bar, 'contextmenu', handleBarContextMenu);
      slot.insertBefore(bar, slot.firstChild);
      lastSig = '';
    } else if (slot.firstElementChild !== bar) { slot.insertBefore(bar, slot.firstChild); }
    const wtCount = wtDisplay ? wtDisplay.worktreeCount : 0;
    const isProtectedOnMain = Boolean(wtDisplay && wtDisplay.isProtected && wtCount > 1);
    const verifyCols = asList(wtDisplay?.verifyCollisions);
    const hasCollision = Boolean((wtDisplay?.collisionCids?.length > 0) || verifyCols.length > 0);
    const isVerifyReady = Boolean(wtDisplay && wtDisplay.verifyReady && !hasCollision);
    const isLinkedWt = Boolean(wtDisplay && wtDisplay.isWorktree);
    const subchatUi = !isDraft && curCid ? getSubchatUi?.() : null;
    const subParentId = subchatUi?.getParentId?.(curCid) || '';
    const subTree = subchatUi ? subchatUi.getTree?.(subParentId || curCid) : null;
    const subChild = subParentId && subTree ? subTree.children.find((c) => c.id === curCid) : null;
    const subBusy = Boolean(subTree && ((subTree.counts?.running || 0) + (subTree.counts?.pending || 0) > 0));
    const subSig = subchatUi ? `${subParentId}|${subTree?.counts?.total || 0}|${subBusy ? 1 : 0}|${subChild?.track || ''}` : '';
    const sig = `${FEAT.i18n ? 'zh' : 'en'}|${project.id}|${project.name}|${project.isRemote ? 1 : 0}|${allProjects.length}|${branch ? 1 : 0}|${gitBadgeText}|${effectiveDirPath}|${wtCount}|${isProtectedOnMain ? 1 : 0}|${hasCollision ? 1 : 0}|${isVerifyReady ? 1 : 0}|${isLinkedWt ? 1 : 0}|${isDraft ? 1 : 0}|${hasNativeConvCrumb ? 1 : 0}|${govChip.sig}|${subSig}`;
    if (sig === lastSig) return;
    lastSig = sig;
    writeAttr(bar, ATTR_ARIA_LABEL, L('当前对话所属项目', 'Conversation project'));
    const doc = bar.ownerDocument || document;
    const switcherNode =
      allProjects.length > 1
        ? h(
            'button',
            {
              doc, type: 'button', className: 'ag-cpb-switch', 'data-ag-cpb-act': 'toggle-menu',
              'aria-expanded': menuOpen ? 'true' : 'false', title: L('切换项目', 'Switch project'),
              'aria-label': L('切换项目', 'Switch project'),
            },
            iconCpbChevron(doc)
          )
        : null;
    const shortPath = effectiveDirPath ? formatShortHomePath(effectiveDirPath) : project.remoteUrl || '';
    const repoTipParts = [];
    if (effectiveDirPath) {
      repoTipParts.push(shortPath);
      if (isProtectedOnMain) repoTipParts.push(L('受保护主干（建议切换到 worktree）', 'Protected main (switch to a worktree)'));
      if (hasCollision) repoTipParts.push(L('警告：存在跨对话/跨 worktree 重叠改动', 'Advisory: overlapping worktree activity detected'));
      if (isVerifyReady) repoTipParts.push(L('验证通过，可一键合入', 'Verified and ready to land'));
      repoTipParts.push(
        worktreeUi
          ? L('左键切换 Worktree / 验收合入，右键复制路径', 'Click for worktrees / verify & land, right-click to copy path')
          : L(`左键在 ${FILE_MANAGER_ZH || '访达'} 中打开，右键复制路径`, `Click to reveal in ${FILE_MANAGER_EN || 'Finder'}, right-click to copy`)
      );
    } else if (remoteLabel) {
      repoTipParts.push(`${project.remoteUrl || remoteLabel} (${L('点击打开远程仓库', 'Click to open remote repository')})`);
    }
    const repoTip = repoTipParts.join(' · ');
    const gitAct = project.dirPath && worktreeUi ? 'open-wt-menu' : 'open-repo';
    const gitNode = gitBadgeText
      ? h(
          'button',
          {
            doc, type: 'button', className: 'ag-cpb-git', 'data-ag-cpb-act': gitAct,
            ...(isProtectedOnMain ? { 'data-protected': 'true' } : {}),
            ...(hasCollision ? { 'data-collision': 'true' } : {}),
            ...(isVerifyReady ? { 'data-verify-ready': 'true' } : {}),
            ...(isLinkedWt ? { 'data-worktree': 'true' } : {}),
            title: repoTip,
          },
          branch ? iconCpbBranch(doc) : iconCpbGlobe(doc), h('span', { doc }, gitBadgeText),
          (hasCollision || isVerifyReady) && h('span', { doc, className: 'ag-cpb-dot', 'aria-hidden': 'true' })
        )
      : null;

    const subchatNodes = !subchatUi ? [] : subParentId
      ? [actionButton(h, { doc, className: 'ag-cpb-subchat-back', 'data-ag-cpb-act': 'subchat-parent', title: L('返回主对话', 'Back to parent chat') }, L('← 主对话', '← Parent')),
         actionButton(h, { doc, className: 'ag-cpb-subchat-btn', 'data-ag-cpb-act': 'subchat-menu', title: L('切换或管理子对话', 'Switch or manage sub-chats') }, `${subChild?.track ? `${subChild.track} · ` : ''}${subTree?.counts?.total || 1} ▾`)]
      : subTree
        ? [actionButton(h, { doc, className: 'ag-cpb-subchat-btn', 'data-ag-cpb-act': 'subchat-menu', ...(subBusy ? { 'data-busy': 'true' } : {}), title: L('管理子对话', 'Manage sub-chats') }, `⎇ ${L('子对话', 'Sub-chats')} ${subTree.counts.total}`, subBusy && h('span', { doc, className: 'ag-cpb-dot', 'aria-hidden': 'true' }))]
        : [actionButton(h, { doc, className: 'ag-cpb-subchat-btn ag-cpb-subchat-empty', 'data-ag-cpb-act': 'subchat-menu', title: L('纳管子对话', 'Adopt sub-chats') }, `⎇ ${L('子对话', 'Sub-chats')}`)];

    setChildren(
      bar,
      classDiv(h, 'ag-cpb-proj-capsule', doc,
        actionButton(h, { doc, className: 'ag-cpb-proj', 'data-ag-cpb-act': 'open-project', 'data-proj-id': project.id, title: L(`打开「${project.name}」项目主页`, `Open ${project.name} project`) },
          project.isRemote ? iconCpbGlobe(doc) : iconCpbFolder(doc),
          classSpan(h, 'ag-cpb-proj-name', doc, project.name)
        ),
        switcherNode
      ),
      gitNode, isDraft && classSpan(h, 'ag-cpb-draft-tag', doc, L('新对话', 'New draft')),
      !isDraft &&
        actionButton(h, { doc, className: 'ag-cpb-new', 'data-ag-cpb-act': 'new-chat', title: L(`在「${project.name}」中新建对话`, `New conversation in ${project.name}`) },
          iconCpbPlus(doc), classSpan(h, 'ag-cpb-new-label', doc, L('新对话', 'New chat'))
        ),
      ...subchatNodes,
      govChip.show &&
        actionButton(h, { doc, className: 'ag-cpb-gov', 'data-ag-cpb-act': 'open-governance', 'data-kind': govChip.kind || 'init', title: govChip.title || '' },
          classSpan(h, 'ag-cpb-gov-lbl', doc, govChip.label || '')
        ),
      hasNativeConvCrumb && h('span', { doc, className: 'ag-cpb-sep ag-cpb-trail-sep', 'aria-hidden': 'true' }, '/')
    );
    if (menuOpen) renderSwitcherMenu(project, allProjects);
  }

  function teardown() {
    if (verifyListenersBound && hasWindow() && isCallable(window.removeEventListener)) {
      unbindEvent(window, EVENT_VERIFY_LAND_STATUS, onVerifyLandStatusChange);
      unbindEvent(window, EVENT_OPEN_VERIFY_LAND_MENU, onOpenVerifyLandMenu);
      verifyListenersBound = false;
    }
    removeBar();
    warmedDirs.clear();
    warmedGovDirs.clear();
  }

  return { sync, teardown, closeMenu };
}
