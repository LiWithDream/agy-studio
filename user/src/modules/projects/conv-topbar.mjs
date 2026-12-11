/**
 * Active Conversation Topbar Project Breadcrumb & Quick Actions (`#agy-conv-project-bar`)
 *
 * Mounts inside the native `@container/titlebar` left slot whenever viewing a conversation
 * (`/c/<id>`) or project-scoped draft (`/?project=<id>`) belonging to a Project:
 * - Clickable `Projects / 📁 <Project> ▾` breadcrumb (1-click return to Project Cockpit)
 * - Portal switcher menu `#agy-conv-project-menu` on `document.body` (immune to titlebar overflow-hidden)
 * - Git branch / remote badge (click opens Finder or remote repository URL)
 * - `+ New chat` button scoped directly to the active Project
 */
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, setChildren, strokeSvg, iconChevronDown16 } from '../../core/dom-svg.mjs';

const BAR_ID = 'agy-conv-project-bar';
const MENU_ID = 'agy-conv-project-menu';

const iconCpbFolder = (doc) =>
  strokeSvg(13, ['M2 4.3a1.1 1.1 0 0 1 1.1-1.1h3.2l1.2 1.3h5.4A1.1 1.1 0 0 1 14 5.6v6.1a1.1 1.1 0 0 1-1.1 1.1H3.1A1.1 1.1 0 0 1 2 11.7V4.3z'], { 'stroke-width': '1.45' }, '0 0 16 16', doc);
const iconCpbGlobe = (doc) =>
  strokeSvg(13, [['circle', { cx: 8, cy: 8, r: 5.8 }], 'M2.4 8h11.2M8 2.2c1.7 1.6 2.6 3.6 2.6 5.8S9.7 12.2 8 13.8C6.3 12.2 5.4 10.2 5.4 8S6.3 3.8 8 2.2z'], { 'stroke-width': '1.4' }, '0 0 16 16', doc);
const iconCpbBranch = (doc) =>
  strokeSvg(11.5, [['circle', { cx: 5, cy: 4.2, r: 1.7 }], ['circle', { cx: 5, cy: 11.8, r: 1.7 }], ['circle', { cx: 11.5, cy: 6.2, r: 1.7 }], 'M5 5.9v4.2M11.5 7.9c0 2-1.5 2.4-3.8 2.4H6.7'], { 'stroke-width': '1.5' }, '0 0 16 16', doc);
const iconCpbChevron = (doc) => iconChevronDown16(11, '1.7', {}, doc);
const iconCpbPlus = (doc) =>
  strokeSvg(12, ['M8 3.3v9.4M3.3 8h9.4'], { 'stroke-width': '1.65', 'stroke-linejoin': null }, '0 0 16 16', doc);
const iconCpbCheck = (doc) =>
  strokeSvg(12, ['M3.2 8.4l3.1 3.1 6.5-6.8'], { 'stroke-width': '1.8' }, '0 0 16 16', doc);

function safeDecodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function hasIndexKey(col, id) {
  if (!col || !id) return false;
  if (typeof col.has === 'function') return col.has(id);
  if (Array.isArray(col)) return col.includes(id);
  if (typeof col === 'object') return Object.prototype.hasOwnProperty.call(col, id);
  return false;
}

export function createConvProjectTopbar(ctx) {
  const {
    FEAT,
    L,
    FILE_MANAGER_ZH,
    FILE_MANAGER_EN,
    rtState,
    pState,
    escapeHtml,
    later,
    getActiveCascadeId,
    decodeFileUriToPath,
    formatShortHomePath,
    resolveProjectsStoreAndBindings,
    collectNativeProjects,
    openProjectsView,
    startNewChatInProject,
    showProjectsFloatingNotice,
    worktreeUi,
    governanceUi,
    fetchProjectWorkspaceStatus,
  } = ctx;

  let menuOpen = false;
  let menuDocBound = false;
  let lastSig = '';
  let lastTopbarCid = '';
  const warmedDirs = new Set();
  const warmedGovDirs = new Set();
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
    const btn = document.querySelector(`#${BAR_ID} .ag-cpb-git[data-ag-cpb-act="open-wt-menu"]`);
    if (!btn) return;
    closeMenu();
    worktreeUi.openTopbarWorktreeMenu(btn, {
      project: resolved.project,
      curCid: resolved.curCid,
      keepOpen: true,
      onAfterChange: () => {
        lastSig = '';
        sync();
      },
    });
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('agy:verify-land-status', onVerifyLandStatusChange);
    window.addEventListener('agy:open-verify-land-menu', onOpenVerifyLandMenu);
    verifyListenersBound = true;
  }

  function findTitlebarMountSlot() {
    const announceSlot = document.querySelector('[data-testid="titlebar-service-announcement-slot"]');
    if (announceSlot && announceSlot.parentElement) {
      const prev = announceSlot.previousElementSibling;
      if (prev && prev.tagName === 'DIV') return prev;
      return announceSlot.parentElement;
    }
    const toolbar = document.querySelector('[data-testid="pane-titlebar-toolbar"]');
    if (toolbar && toolbar.parentElement) {
      const first = toolbar.parentElement.firstElementChild;
      if (first && first !== toolbar && first.tagName === 'DIV') return first;
      return toolbar.parentElement;
    }
    const tb = document.querySelector('[class*="@container/titlebar"]');
    if (tb) {
      const first = tb.firstElementChild;
      if (first && first.tagName === 'DIV') return first;
      return tb;
    }
    return null;
  }

  function resolveCurrentLocation(bindings) {
    const rLoc = bindings && bindings.router && bindings.router.state && bindings.router.state.location;
    const winPathname = typeof window !== 'undefined' && window.location ? String(window.location.pathname || '') : '';
    const winSearch = typeof window !== 'undefined' && window.location ? String(window.location.search || '') : '';
    const pathname = rLoc && typeof rLoc.pathname === 'string' && rLoc.pathname ? rLoc.pathname : winPathname || '/';
    let urlPid = '';
    if (rLoc && rLoc.search && typeof rLoc.search === 'object' && typeof rLoc.search.project === 'string') {
      urlPid = rLoc.search.project;
    }
    if (!urlPid && rLoc && typeof rLoc.searchStr === 'string' && rLoc.searchStr) {
      try {
        urlPid = new URLSearchParams(rLoc.searchStr).get('project') || '';
      } catch {}
    }
    if (!urlPid && winSearch) {
      try {
        urlPid = new URLSearchParams(winSearch).get('project') || '';
      } catch {}
    }
    const settingsOpen = /(?:^|[?&])settingsOpen=true(?:&|$)/i.test(winSearch);
    return { pathname, urlPid, settingsOpen };
  }

  function resolveActiveConversationProject() {
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const { pathname, urlPid, settingsOpen } = resolveCurrentLocation(bindings);
    if (settingsOpen) return null;

    const hasRouterLoc = Boolean(bindings && bindings.router && bindings.router.state && bindings.router.state.location);
    const routeCidMatch = pathname.match(/^\/c\/([^/?#]+)/);
    const curCid = routeCidMatch
      ? safeDecodeSegment(routeCidMatch[1])
      : hasRouterLoc && (pathname === '/' || pathname === '')
        ? ''
        : getActiveCascadeId() || '';
    const isConvRoute = pathname.startsWith('/c/') || Boolean(curCid && !hasRouterLoc && pathname === '/');
    const isHomeRoute = pathname === '/' || pathname === '';
    if (!isConvRoute && !isHomeRoute) return null;

    const allProjects = collectNativeProjects();
    if (!allProjects.length) return null;

    const state = store && typeof store.getState === 'function' ? store.getState() : null;
    const summaries = (state && state.trajectorySummaries && state.trajectorySummaries.summaries) || {};
    const sum = curCid ? summaries[curCid] : null;
    const norm = (p) => String(p || '').replace(/\/+$/, '').toLowerCase();

    let pid = '';
    if (sum) {
      pid = String((sum.trajectoryMetadata && sum.trajectoryMetadata.projectId) || sum.projectId || '');
      if ((!pid || pid === 'outside-of-project') && curCid && state) {
        const byProject = state.trajectorySummaries && state.trajectorySummaries.indexes && state.trajectorySummaries.indexes.byProject;
        if (byProject && typeof byProject === 'object') {
          for (const [candPid, rawIds] of Object.entries(byProject)) {
            if (!candPid || candPid === 'outside-of-project') continue;
            if (hasIndexKey(rawIds, curCid)) {
              pid = candPid;
              break;
            }
          }
        }
      }
    } else if (isHomeRoute && urlPid && urlPid !== 'outside-of-project') {
      pid = urlPid;
    }

    let project = pid && pid !== 'outside-of-project' ? allProjects.find((p) => p.id === pid) || null : null;

    if (!project && sum) {
      const wsList = (sum.workspaces || []).concat((sum.trajectoryMetadata && sum.trajectoryMetadata.workspaces) || []);
      const rawUris = ((sum.trajectoryMetadata && sum.trajectoryMetadata.workspaceUris) || []).concat(
        wsList.map((ws) => ws && (ws.workspaceFolderAbsoluteUri || ws.uri || ws))
      );
      for (const rawUri of rawUris) {
        if (typeof rawUri !== 'string' || !rawUri.trim()) continue;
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
    const menu = document.getElementById(MENU_ID);
    if (menu) menu.remove();
    const sw = document.querySelector(`#${BAR_ID} [data-ag-cpb-act="toggle-menu"]`);
    if (sw) sw.setAttribute('aria-expanded', 'false');
    if (menuDocBound) {
      document.removeEventListener('mousedown', onDocMouseDown, true);
      document.removeEventListener('keydown', onDocKeyDown, true);
      window.removeEventListener('resize', closeMenu);
      menuDocBound = false;
    }
  }

  function onDocMouseDown(ev) {
    const t = ev && ev.target;
    if (t && t.closest && t.closest(`#${MENU_ID}, #${BAR_ID} [data-ag-cpb-act="toggle-menu"]`)) return;
    closeMenu();
  }

  function onDocKeyDown(ev) {
    if (ev && ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu();
    }
  }

  function renderSwitcherMenu(activeProject, allProjects) {
    const anchor = document.querySelector(`#${BAR_ID} .ag-cpb-proj-capsule`);
    if (!anchor || !document.body) {
      closeMenu();
      return;
    }
    let menu = document.getElementById(MENU_ID);
    if (!menu) {
      menu = document.createElement('div');
      menu.id = MENU_ID;
      menu.setAttribute('data-maga-own', '1');
      menu.setAttribute('data-ag-i18n-ignore', '1');
      menu.setAttribute('role', 'menu');
      menu.addEventListener('click', (ev) => {
        const newInBtn = ev.target && ev.target.closest && ev.target.closest('[data-ag-cpb-new-in-proj]');
        if (newInBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const pid = newInBtn.getAttribute('data-ag-cpb-new-in-proj');
          const target = collectNativeProjects().find((p) => p.id === pid);
          closeMenu();
          if (target) focusOrStartNewChat(target);
          return;
        }
        const pickBtn = ev.target && ev.target.closest && ev.target.closest('[data-ag-cpb-pick-proj]');
        if (pickBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const pid = pickBtn.getAttribute('data-ag-cpb-pick-proj');
          closeMenu();
          if (pid) openProjectsView(pid);
          return;
        }
        const allBtn = ev.target && ev.target.closest && ev.target.closest('[data-ag-cpb-menu-all]');
        if (allBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          closeMenu();
          openProjectsView(null);
        }
      });
      document.body.appendChild(menu);
    }

    const doc = menu.ownerDocument || document;
    setChildren(
      menu,
      h('div', { doc, className: 'ag-cpb-menu-hdr' }, L('跳转项目工作区', 'Switch project workspace')),
      h(
        'div',
        { doc, className: 'ag-cpb-menu-list' },
        allProjects.map((p) => {
          const isCur = p.id === activeProject.id;
          const cnt = Array.isArray(p.chats) ? p.chats.length : 0;
          return h(
            'div',
            { doc, className: 'ag-cpb-menu-row', ...(isCur ? { 'data-current': 'true' } : {}) },
            h(
              'button',
              { doc, type: 'button', className: 'ag-cpb-menu-main', 'data-ag-cpb-pick-proj': p.id, role: 'menuitem' },
              h('span', { doc, className: 'ag-cpb-menu-ico' }, p.isRemote ? iconCpbGlobe(doc) : iconCpbFolder(doc)),
              h('span', { doc, className: 'ag-cpb-menu-name' }, p.name),
              cnt > 0 && h('span', { doc, className: 'ag-cpb-menu-cnt' }, String(cnt)),
              isCur && h('span', { doc, className: 'ag-cpb-menu-check' }, iconCpbCheck(doc))
            ),
            h(
              'button',
              {
                doc,
                type: 'button',
                className: 'ag-cpb-menu-new',
                'data-ag-cpb-new-in-proj': p.id,
                title: L(`在「${p.name}」中新建对话`, `New chat in ${p.name}`),
                'aria-label': L('在此项目新建对话', 'New chat in project'),
              },
              iconCpbPlus(doc)
            )
          );
        })
      ),
      h('div', { doc, className: 'ag-cpb-menu-sep' }),
      h(
        'button',
        { doc, type: 'button', className: 'ag-cpb-menu-footer', 'data-ag-cpb-menu-all': 'true' },
        L('查看全部项目…', 'View all projects…')
      )
    );

    const r = anchor.getBoundingClientRect();
    const vw = window.innerWidth || 1200;
    const left = Math.min(Math.max(8, r.left), Math.max(8, vw - 252));
    const top = Math.max(38, Math.round(r.bottom + 6));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${top}px`;

    if (!menuDocBound) {
      document.addEventListener('mousedown', onDocMouseDown, true);
      document.addEventListener('keydown', onDocKeyDown, true);
      window.addEventListener('resize', closeMenu);
      menuDocBound = true;
    }
  }

  function focusOrStartNewChat(project) {
    if (!project) return;
    const resolved = resolveActiveConversationProject();
    if (resolved && resolved.isDraft && resolved.project.id === project.id) {
      const box = document.getElementById('antigravity.agentSidePanelInputBox');
      const editable = box && (box.querySelector('[contenteditable="true"], textarea, input') || box);
      if (editable && typeof editable.focus === 'function') editable.focus();
      return;
    }
    startNewChatInProject(project);
    later(() => {
      const box = document.getElementById('antigravity.agentSidePanelInputBox');
      const editable = box && (box.querySelector('[contenteditable="true"], textarea, input') || box);
      if (editable && typeof editable.focus === 'function') editable.focus();
    }, 180);
  }

  function maybeWarmProjectContext(dirPath) {
    if (!dirPath || warmedDirs.has(dirPath) || pState.projectsContextMap[dirPath]) return;
    if (!desktopRpc.isAvailable()) return;
    warmedDirs.add(dirPath);
    desktopRpc.project.context
      .read({ dirPath }, { timeoutMs: 6000 })
      .then((res) => {
        if (rtState.disposed) return;
        if (!res || !res.ok) {
          warmedDirs.delete(dirPath);
          return;
        }
        pState.projectsContextMap[dirPath] = res;
        lastSig = '';
        sync();
      });
  }

  function maybeWarmGovernanceStatus(dirPath) {
    if (!dirPath || warmedGovDirs.has(dirPath) || pState.pdWorkflowPolicyByProj?.[dirPath]) return;
    if (typeof fetchProjectWorkspaceStatus !== 'function' || !desktopRpc.isAvailable()) return;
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
              .then((retryRes) => {
                if (!rtState.disposed && retryRes?.ok) {
                  lastSig = '';
                  sync();
                }
              })
              .catch(() => {});
          }, 1500);
        } else {
          warmedGovDirs.delete(dirPath);
        }
      })
      .catch(() => {
        warmedGovDirs.delete(dirPath);
      });
  }

  function clearHiddenNativeProjCrumbs() {
    document.querySelectorAll('[data-maga-hide-native-proj-crumb]').forEach((el) => {
      el.removeAttribute('data-maga-hide-native-proj-crumb');
    });
  }

  function syncNativeBreadcrumbDedup(slot) {
    let hasNativeConvCrumb = false;
    const nav = slot && slot.querySelector('nav[aria-label="Breadcrumb"]');
    const desiredHide = new Set();
    if (nav) {
      const items = nav.querySelectorAll('ol > li');
      for (const li of items) {
        const isProjSeg = Boolean(
          li.querySelector('a[href*="project="], [aria-label^="Project:"], [aria-label^="项目"]')
        );
        if (isProjSeg) {
          desiredHide.add(li);
        } else {
          hasNativeConvCrumb = true;
        }
      }
    }
    document.querySelectorAll('[data-maga-hide-native-proj-crumb]').forEach((el) => {
      if (!desiredHide.has(el)) el.removeAttribute('data-maga-hide-native-proj-crumb');
    });
    for (const li of desiredHide) {
      if (li.getAttribute('data-maga-hide-native-proj-crumb') !== '1') {
        li.setAttribute('data-maga-hide-native-proj-crumb', '1');
      }
    }
    return hasNativeConvCrumb;
  }

  function removeBar() {
    closeMenu();
    worktreeUi?.closeWorktreeMenu?.();
    clearHiddenNativeProjCrumbs();
    lastSig = '';
    lastTopbarCid = '';
    const el = document.getElementById(BAR_ID);
    if (el) el.remove();
  }

  function handleBarClick(ev) {
    const btn = ev.target && ev.target.closest && ev.target.closest('[data-ag-cpb-act]');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    const act = btn.getAttribute('data-ag-cpb-act');
    const resolved = resolveActiveConversationProject();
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
      if (menuOpen) {
        closeMenu();
      } else {
        menuOpen = true;
        btn.setAttribute('aria-expanded', 'true');
        renderSwitcherMenu(project, allProjects);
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
        worktreeUi.openTopbarWorktreeMenu(btn, {
          project,
          curCid,
          onAfterChange: () => {
            lastSig = '';
            sync();
          },
        });
        return;
      }
    }
    if (act === 'open-repo' || act === 'open-wt-menu') {
      closeMenu();
      worktreeUi?.closeWorktreeMenu?.();
      const ctxData = project.dirPath ? pState.projectsContextMap[project.dirPath] : null;
      const wsData = project.dirPath ? pState.projectsWorkspaceStatusMap[project.dirPath] : null;
      const remoteUrl = (wsData && wsData.remoteUrl) || (ctxData && ctxData.remoteUrl) || project.remoteUrl || '';
      if (!project.dirPath && remoteUrl && desktopRpc.isAvailable()) {
        desktopRpc.host.url.open({ url: remoteUrl });
      } else if (project.dirPath && desktopRpc.isAvailable()) {
        const wtDisplay = worktreeUi ? worktreeUi.resolveConvWorktreeDisplay(project.dirPath, curCid) : null;
        const targetDir = (wtDisplay && wtDisplay.worktreePath) || project.dirPath;
        desktopRpc.host.file.reveal(
          { targetPath: targetDir, dirPath: project.dirPath, openFolder: true },
          { timeoutMs: 5000 }
        );
      }
    }
  }

  function handleBarContextMenu(ev) {
    const repoBtn = ev.target && ev.target.closest && ev.target.closest('[data-ag-cpb-act="open-repo"], [data-ag-cpb-act="open-wt-menu"]');
    if (!repoBtn) return;
    const resolved = resolveActiveConversationProject();
    if (!resolved || !resolved.project) return;
    const { project, curCid } = resolved;
    const wtDisplay = project.dirPath && worktreeUi ? worktreeUi.resolveConvWorktreeDisplay(project.dirPath, curCid) : null;
    const copyVal = (wtDisplay && wtDisplay.worktreePath) || project.dirPath || project.remoteUrl || '';
    if (!copyVal || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
    ev.preventDefault();
    ev.stopPropagation();
    const notice = project.dirPath
      ? L('已复制工作树路径', 'Worktree path copied')
      : L('已复制仓库链接', 'Repository URL copied');
    navigator.clipboard.writeText(copyVal).then(
      () => showProjectsFloatingNotice(notice),
      () => {}
    );
  }

  function sync() {
    if (rtState.disposed || !FEAT.projects || rtState.projectsViewOpen) {
      removeBar();
      return;
    }
    const slot = findTitlebarMountSlot();
    if (!slot) {
      removeBar();
      return;
    }
    const resolved = resolveActiveConversationProject();
    if (!resolved || !resolved.project) {
      removeBar();
      return;
    }

    const { project, allProjects, curCid, isDraft } = resolved;
    if (curCid !== lastTopbarCid) {
      lastTopbarCid = curCid;
      closeMenu();
      worktreeUi?.closeWorktreeMenu?.();
    }
    if (project.dirPath) {
      maybeWarmProjectContext(project.dirPath);
      maybeWarmGovernanceStatus(project.dirPath);
    }

    const ctxData = project.dirPath ? pState.projectsContextMap[project.dirPath] : null;
    const wsData = project.dirPath ? pState.projectsWorkspaceStatusMap[project.dirPath] : null;
    const wtDisplay = project.dirPath && worktreeUi ? worktreeUi.resolveConvWorktreeDisplay(project.dirPath, curCid) : null;
    const branch = String((wtDisplay && wtDisplay.branch) || (wsData && wsData.branch) || (ctxData && ctxData.gitBranch) || '').trim();
    const effectiveDirPath = (wtDisplay && wtDisplay.worktreePath) || project.dirPath || '';
    const remoteLabel = String((wsData && wsData.remoteLabel) || (ctxData && ctxData.remoteLabel) || project.remoteLabel || '').trim();
    const gitBadgeText = branch || (!project.dirPath && remoteLabel ? remoteLabel : '');
    const govChip = governanceUi?.getTopbarGovernanceChipState?.(project) || { show: false, sig: '0' };

    const hasNativeConvCrumb = syncNativeBreadcrumbDedup(slot);

    let bar = document.getElementById(BAR_ID);
    if (!bar || bar.parentElement !== slot) {
      if (bar) bar.remove();
      bar = document.createElement('nav');
      bar.id = BAR_ID;
      bar.setAttribute('data-maga-own', '1');
      bar.setAttribute('data-ag-i18n-ignore', '1');
      bar.setAttribute('aria-label', L('当前对话所属项目', 'Conversation project'));
      bar.addEventListener('click', handleBarClick);
      bar.addEventListener('contextmenu', handleBarContextMenu);
      slot.insertBefore(bar, slot.firstChild);
      lastSig = '';
    } else if (slot.firstElementChild !== bar) {
      slot.insertBefore(bar, slot.firstChild);
    }

    const wtCount = wtDisplay ? wtDisplay.worktreeCount : 0;
    const isProtectedOnMain = Boolean(wtDisplay && wtDisplay.isProtected && wtCount > 1);
    const verifyCols = Array.isArray(wtDisplay?.verifyCollisions) ? wtDisplay.verifyCollisions : [];
    const hasCollision = Boolean((wtDisplay && wtDisplay.collisionCids && wtDisplay.collisionCids.length > 0) || verifyCols.length > 0);
    const isVerifyReady = Boolean(wtDisplay && wtDisplay.verifyReady && !hasCollision);
    const isLinkedWt = Boolean(wtDisplay && wtDisplay.isWorktree);
    const sig = `${FEAT.i18n ? 'zh' : 'en'}|${project.id}|${project.name}|${project.isRemote ? 1 : 0}|${allProjects.length}|${branch ? 1 : 0}|${gitBadgeText}|${effectiveDirPath}|${wtCount}|${isProtectedOnMain ? 1 : 0}|${hasCollision ? 1 : 0}|${isVerifyReady ? 1 : 0}|${isLinkedWt ? 1 : 0}|${isDraft ? 1 : 0}|${hasNativeConvCrumb ? 1 : 0}|${govChip.sig}`;
    if (sig === lastSig) return;
    lastSig = sig;
    bar.setAttribute('aria-label', L('当前对话所属项目', 'Conversation project'));

    const doc = bar.ownerDocument || document;
    const switcherNode =
      allProjects.length > 1
        ? h(
            'button',
            {
              doc,
              type: 'button',
              className: 'ag-cpb-switch',
              'data-ag-cpb-act': 'toggle-menu',
              'aria-expanded': menuOpen ? 'true' : 'false',
              title: L('切换项目', 'Switch project'),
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
            doc,
            type: 'button',
            className: 'ag-cpb-git',
            'data-ag-cpb-act': gitAct,
            ...(isProtectedOnMain ? { 'data-protected': 'true' } : {}),
            ...(hasCollision ? { 'data-collision': 'true' } : {}),
            ...(isVerifyReady ? { 'data-verify-ready': 'true' } : {}),
            ...(isLinkedWt ? { 'data-worktree': 'true' } : {}),
            title: repoTip,
          },
          branch ? iconCpbBranch(doc) : iconCpbGlobe(doc),
          h('span', { doc }, gitBadgeText),
          (hasCollision || isVerifyReady) && h('span', { doc, className: 'ag-cpb-dot', 'aria-hidden': 'true' })
        )
      : null;

    setChildren(
      bar,
      h(
        'div',
        { doc, className: 'ag-cpb-proj-capsule' },
        h(
          'button',
          {
            doc,
            type: 'button',
            className: 'ag-cpb-proj',
            'data-ag-cpb-act': 'open-project',
            'data-proj-id': project.id,
            title: L(`打开「${project.name}」项目主页`, `Open ${project.name} project`),
          },
          project.isRemote ? iconCpbGlobe(doc) : iconCpbFolder(doc),
          h('span', { doc, className: 'ag-cpb-proj-name' }, project.name)
        ),
        switcherNode
      ),
      gitNode,
      isDraft && h('span', { doc, className: 'ag-cpb-draft-tag' }, L('新对话', 'New draft')),
      !isDraft &&
        h(
          'button',
          {
            doc,
            type: 'button',
            className: 'ag-cpb-new',
            'data-ag-cpb-act': 'new-chat',
            title: L(`在「${project.name}」中新建对话`, `New conversation in ${project.name}`),
          },
          iconCpbPlus(doc),
          h('span', { doc, className: 'ag-cpb-new-label' }, L('新对话', 'New chat'))
        ),
      govChip.show &&
        h(
          'button',
          {
            doc,
            type: 'button',
            className: 'ag-cpb-gov',
            'data-ag-cpb-act': 'open-governance',
            'data-kind': govChip.kind || 'init',
            title: govChip.title || '',
          },
          h('span', { doc, className: 'ag-cpb-gov-lbl' }, govChip.label || '')
        ),
      hasNativeConvCrumb && h('span', { doc, className: 'ag-cpb-sep ag-cpb-trail-sep', 'aria-hidden': 'true' }, '/')
    );

    if (menuOpen) renderSwitcherMenu(project, allProjects);
  }

  function teardown() {
    if (verifyListenersBound && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('agy:verify-land-status', onVerifyLandStatusChange);
      window.removeEventListener('agy:open-verify-land-menu', onOpenVerifyLandMenu);
      verifyListenersBound = false;
    }
    removeBar();
    warmedDirs.clear();
    warmedGovDirs.clear();
  }

  return {
    sync,
    teardown,
    closeMenu,
  };
}
