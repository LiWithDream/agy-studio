/** Native project discovery, local mutations, context updates and action menu. */
import {
  findAncestorProvider, providerValues, decodeFileUri as decodeFileUriToPath, asList, asText, hasDocument, isArray, isCallable, isRecord,
  isString, trimText, summaryGet, summariesOf, indexesOf,
} from '../../core/env.mjs';
import { buildSummariesProjectIndex, isReadOnlyProject, isRemoteProjectId, projectIdentity } from './projection.mjs';
import { rpcReady } from '../../core/ui-helpers.mjs';
import {
  appendNode, bindEvent, dropAttr, elementById, findOne, nearest, newElement, pageElement, pageElements, readAttr,
  stopEvent, unbindEvent, writeAttr, actionButton, classDiv, classSpan, ATTR_AG_I18N_IGNORE, ATTR_MENU_OPEN,
  SEL_AUTOMATIONS_BUTTON, SEL_BG_SIDEBAR, SEL_CONVERSATION_LIST_SIDEBAR, SEL_PROJECT_HEADER, UI_AG_PM_ERROR,
  UI_AG_PM_ICON, UI_AG_PM_PRIMARY_BTN, UI_AG_PM_SECONDARY_BTN, UI_AG_PM_TITLE, UI_AG_PM_TITLE_WRAP,
  UI_AG_PROJECT_ACTION_MENU, h, setChildren, renderIcon,
} from '../../core/dom.mjs';
import { ensureModalHost, modalCloseButton, bindModalClose } from './shared.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';

export function createProjectNativeStore(ctx) {
  const { FEAT, L, FILE_MANAGER_ZH, FILE_MANAGER_EN, rtState, pState, ICONS, pHooks, activeReactFiber, invalidateOverviewSnapshotCache, isSidebarVisibleSummary, classifySidebarConversation, pickDominantRunningSubkind, findSidebarBindings, scheduleSidebarSync, closeRecentRowMenu, getActiveCascadeId } = ctx;
  const { SVG_CLAUDE_PROJECTS_ICON, SVG_PROJ_SETTINGS, RECENT_FOLDER_SVG, RECENT_RENAME_SVG, RECENT_ARCHIVE_SVG, RECENT_TRASH_SVG } = ICONS;
  const renderProjectsView = (...args) => pHooks.renderProjectsView?.(...args);
  const closeProjectsModal = (...args) => pHooks.closeProjectsModal?.(...args);
  const showProjectsFloatingNotice = (...args) => pHooks.showProjectsFloatingNotice?.(...args);
  const bumpOptimisticEpoch = () => { pState.optimisticEpoch = (pState.optimisticEpoch || 0) + 1; };
  const nativeProjectsMemo = { full: null, stub: null };

  function clearNewProjectWatcher() {
    if (isCallable(pState.newProjectWatchCleanup)) {
      const fn = pState.newProjectWatchCleanup;
      pState.newProjectWatchCleanup = null;
      try { fn(); } catch {}
    }
  }

  function formatShortHomePath(absPath) {
    const p = trimText(absPath);
    if (!p) return '';
    return p.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~');
  }

  function normalizeRemoteGitUrl(raw) {
    const s = trimText(raw);
    if (!s || /[\r\n\0\s]/.test(s) || /^file:\/\//i.test(s)) return null;
    let candidate = '';
    const scpM = s.match(/^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^/].+)$/);
    if (scpM && !/^[a-zA-Z]+:\/\//.test(s)) {
      candidate = `https://${scpM[1]}/${scpM[2].replace(/^\/+/, '')}`;
    } else if (/^(?:ssh|git):\/\//i.test(s)) {
      const protoM = s.match(/^(?:ssh|git):\/\/(?:[^/@]+@)?([^/:]+)(?::\d+)?\/(.+)$/i);
      if (protoM) candidate = `https://${protoM[1]}/${protoM[2].replace(/^\/+/, '')}`;
    } else if (/^https?:\/\//i.test(s)) { candidate = s; } else { return null; }
    try {
      const u = new URL(candidate);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      const cleanPath = u.pathname.replace(/\.git$/i, '').replace(/\/+$/, '');
      const href = `${u.protocol}//${u.host}${cleanPath}`, trimmed = cleanPath.replace(/^\/+/, '');
      const hostLower = u.hostname.toLowerCase();
      const label =
        trimmed && (hostLower === 'github.com' || hostLower === 'gitlab.com' || hostLower === 'bitbucket.org')
          ? trimmed
          : trimmed ? `${u.host}/${trimmed}` : u.host;
      return { remoteUrl: href, remoteLabel: label };
    } catch { return null; }
  }

  function extractProjectRemoteInfo(rawProj, rawRecord = null) {
    const tryValue = (val) => {
      if (!val) return null;
      if (isString(val)) return normalizeRemoteGitUrl(val);
      if (typeof val !== 'object') return null;
      for (const key of ['remoteUrl', 'repoUrl', 'repositoryUrl', 'gitUrl', 'githubUrl', 'htmlUrl', 'url', 'uri', 'cloneUrl', 'sshUrl']) {
        if (isString(val[key])) { const hit = normalizeRemoteGitUrl(val[key]); if (hit) return hit; }
      }
      if (isString(val.owner) && typeof (val.repo || val.name) === 'string') {
        const slug = `${val.owner.trim()}/${String(val.repo || val.name).trim()}`;
        const hit = normalizeRemoteGitUrl(`https://github.com/${slug}`);
        if (hit) return hit;
      }
      if (isString(val.githubRepo) && /^[^/\s]+\/[^/\s]+$/.test(val.githubRepo.trim())) {
        const hit = normalizeRemoteGitUrl(`https://github.com/${val.githubRepo.trim()}`);
        if (hit) return hit;
      }
      return null;
    };
    const uris = asList(rawProj?.folderUris);
    for (const u of uris) { const hit = normalizeRemoteGitUrl(u); if (hit) return hit; }
    const directHit = tryValue(rawProj);
    if (directHit) return directHit;
    const rec = rawRecord || null, recHit = tryValue(rec);
    if (recHit) return recHit;
    const resources = asList(rec?.projectResources?.resources);
    for (const r of resources) {
      if (!isRecord(r)) continue;
      for (const nested of [r, r.gitRepo, r.repository, r.remoteRepo, r.githubRepository, r.gitFolder, r.repo]) {
        const hit = tryValue(nested);
        if (hit) return hit;
      }
    }
    return { remoteUrl: '', remoteLabel: '' };
  }

  function formatProjectTimeAgo(sec) {
    const s = Number(sec) || 0;
    if (!s) return '';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - s);
    if (diff < 60) return L('刚刚', 'now');
    if (diff < 3600) { const mins = Math.floor(diff / 60); return FEAT.i18n ? `${mins} 分钟前` : `${mins}m`; }
    if (diff < 86400) { const hrs = Math.floor(diff / 3600); return FEAT.i18n ? `${hrs} 小时前` : `${hrs}h`; }
    const days = Math.floor(diff / 86400);
    if (days < 30) return FEAT.i18n ? `${days} 天前` : `${days}d ago`;
    const dt = new Date(s * 1000);
    return FEAT.i18n ? `${dt.getMonth() + 1}月${dt.getDate()}日` : `${dt.getMonth() + 1}/${dt.getDate()}`;
  }

  function projectAnchors() {
    return [
      pageElement(SEL_PROJECT_HEADER), pageElement(SEL_AUTOMATIONS_BUTTON),
      pageElement(SEL_CONVERSATION_LIST_SIDEBAR), pageElement(SEL_BG_SIDEBAR), elementById('root')?.firstElementChild,
    ];
  }

  function resolveProjectsStoreAndBindings() {
    let bindings = findSidebarBindings();
    let store = bindings?.store || rtState.sidebarStoreRef || null, router = bindings?.router || null;
    if (hasDocument() && (!store || !router)) {
      for (const anchor of projectAnchors()) {
        let f = anchor && activeReactFiber(anchor);
        for (let d = 0; f && d < 42 && (!store || !router); d++, f = f.return) {
          const mp = f.memoizedProps;
          if (!store && isCallable(mp?.sidebarStore?.getState)) store = mp.sidebarStore;
          if (!router && isCallable(mp?.sidebarRouter?.navigate)) router = mp.sidebarRouter;
          for (const value of providerValues(f)) {
            if (!store && isCallable(value?.store?.getState)) store = value.store;
            if (!router && value?.state?.location && isCallable(value.navigate)) router = value;
          }
        }
        if (store && router) break;
      }
    }
    if (!bindings && (store || router)) {
      bindings = { store, router, stepHandler: null, actionsCtx: null, groupsById: new Map(), projectLabels: new Map() };
    } else if (bindings && router && !bindings.router) { bindings = Object.assign({}, bindings, { router }); }
    return { store, bindings };
  }

  function indexConversations(state, projects) {
    return buildSummariesProjectIndex(state, projects, {
      activeCid: getActiveCascadeId?.() || '',
      windowFocused: !hasDocument() || !isCallable(document.hasFocus) || document.hasFocus(),
      classifyConversation: classifySidebarConversation,
    });
  }

  function collectProjectConversations(project, state, prebuiltIndex = null) {
    if (!project || !state) return [];
    const index = prebuiltIndex || indexConversations(state, [project]);
    const items = index.chatsByProject.get(project) || [];
    return items.filter(chat => {
      if (chat.isRemote) return true;
      const sum = summaryGet(state, chat.id);
      return trimText(sum?.annotations?.title || sum?.summary) && isSidebarVisibleSummary(chat.id, sum, state);
    }).sort((a, b) => b.pinned - a.pinned || b.lastSec - a.lastSec);
  }

  function resolveProjectManagementService() {
    if (isCallable(pState.projectMgmtSvcRef?.deleteProject)) return pState.projectMgmtSvcRef;
    return pState.projectMgmtSvcRef = findAncestorProvider(projectAnchors(), activeReactFiber, value => {
      if (!isRecord(value)) return;
      const service = value.core?.projectManagementService;
      return isCallable(service?.deleteProject) ? service : isCallable(value.deleteProject) && value;
    });
  }

  function getRawNativeProjectRecord(projectId, svc) {
    if (isRemoteProjectId(projectId) || isReadOnlyProject(projectId)) return null;
    const pm = svc || resolveProjectManagementService();
    try {
      const record = pm?.getProjectStateProvider?.(projectId)?.getState?.()?.project;
      if (isRecord(record)) return record;
    } catch {}
    try {
      const list = pm?.projectsStateProvider?.getState?.();
      return list?.find(item => item?.project?.id === projectId)?.project || null;
    } catch { return null; }
  }

  function canManage(project) {
    return project?.id && !project.isBuiltin && !isReadOnlyProject(project);
  }

  function syncProjects(success) {
    if (rtState.disposed) return;
    if (rtState.projectsViewOpen) renderProjectsView();
    if (success) scheduleSidebarSync();
  }

  async function renameNativeProject(project, nextName) {
    if (isReadOnlyProject(project)) return { ok: false, error: 'remote_project_read_only' };
    const trimmed = trimText(nextName);
    if (!project?.id || project.isBuiltin || !trimmed) return { ok: false, error: 'invalid_name' };
    const pm = resolveProjectManagementService();
    if (!isCallable(pm?.updateProject)) return { ok: false, error: 'service_unavailable' };
    const raw = getRawNativeProjectRecord(project.id, pm);
    if (!raw) return { ok: false, error: 'project_record_unavailable' };
    pState.optimisticProjectNames.set(project.id, trimmed);
    bumpOptimisticEpoch();
    if (rtState.projectsViewOpen) renderProjectsView();
    try {
      await pm.updateProject(Object.assign({}, raw, { name: trimmed }));
      syncProjects(true);
      return { ok: true };
    } catch (err) {
      pState.optimisticProjectNames.delete(project.id);
      bumpOptimisticEpoch();
      syncProjects(false);
      return { ok: false, error: String((err && err.message) || err || 'rename_failed') };
    }
  }

  async function archiveNativeProject(project) {
    if (!canManage(project)) return false;
    const pm = resolveProjectManagementService();
    if (!isCallable(pm?.updateProject)) return false;
    const raw = getRawNativeProjectRecord(project.id, pm);
    if (!raw) return false;
    pState.optimisticallyArchivedProjectIds.set(project.id, Date.now());
    bumpOptimisticEpoch();
    if (pState.activeProjectId === project.id) { pState.activeProjectId = null; pState.projectSelectedFolderPath = ''; }
    if (rtState.projectsViewOpen) renderProjectsView();
    try {
      await pm.updateProject(Object.assign({}, raw, { archived: true }));
      syncProjects(true);
      return true;
    } catch {
      pState.optimisticallyArchivedProjectIds.delete(project.id);
      bumpOptimisticEpoch();
      syncProjects(false);
      return false;
    }
  }

  async function deleteNativeProject(project) {
    if (!canManage(project)) return false;
    const pm = resolveProjectManagementService();
    if (!isCallable(pm?.deleteProject)) return false;
    const { bindings } = resolveProjectsStoreAndBindings();
    pState.optimisticallyDeletedProjectIds.add(project.id);
    pState.optimisticProjectNames.delete(project.id);
    bumpOptimisticEpoch();
    pState.projectComposerDrafts.delete(project.id);
    if (pState.activeProjectId === project.id) {
      pState.activeProjectId = null;
      pState.projectFolderDropdownOpen = false;
      pState.projectFolderSearch = '';
      pState.projectSelectedFolderPath = '';
    }
    if (rtState.projectsViewOpen) renderProjectsView();
    try {
      await pm.deleteProject(project.id);
      const router = bindings?.router, loc = router?.state?.location;
      if (isCallable(router?.navigate) && loc?.search?.project === project.id) {
        try {
          router.navigate({
            to: loc.pathname || '/',
            search: (prev) => {
              const next = Object.assign({}, prev || {});
              delete next.project;
              return next;
            },
            replace: true
          });
        } catch {}
      }
      syncProjects(true);
      return true;
    } catch {
      pState.optimisticallyDeletedProjectIds.delete(project.id);
      bumpOptimisticEpoch();
      syncProjects(false);
      return false;
    }
  }

  function openNativeProjectSettings(project) {
    if (!canManage(project)) return;
    const { bindings } = resolveProjectsStoreAndBindings();
    const router = bindings?.router;
    if (isCallable(router?.navigate)) {
      try {
        router.navigate({
          search: (prev) => Object.assign({}, prev || {}, { settingsOpen: 'true', settingsProjectId: project.id })
        });
        return;
      } catch {}
    }
    const settingsBtn = pageElement('[data-testid="settings-button"]');
    if (settingsBtn) settingsBtn.click();
  }

  function closeProjectActionMenu() {
    pState.projectMenuState = null;
    const menu = elementById(UI_AG_PROJECT_ACTION_MENU);
    if (menu) menu.remove();
    pageElements('[data-ag-proj-menu][data-menu-open], [data-ag-pd-proj-menu][data-menu-open]').forEach((b) => {
      dropAttr(b, ATTR_MENU_OPEN);
    });
    if (pState.projectMenuDocBound) {
      unbindEvent(document, 'mousedown', onProjectMenuDocDown, true);
      unbindEvent(window, 'resize', closeProjectActionMenu);
      pState.projectMenuDocBound = false;
    }
  }

  function onProjectMenuDocDown(ev) {
    const t = ev && ev.target;
    if (nearest(t, '#ag-project-action-menu, [data-ag-proj-menu], [data-ag-pd-proj-menu]')) return;
    closeProjectActionMenu();
  }

  function renderProjectActionMenu() {
    const st = pState.projectMenuState;
    if (!st?.project || isReadOnlyProject(st.project)) { closeProjectActionMenu(); return; }
    let menu = elementById(UI_AG_PROJECT_ACTION_MENU);
    if (!menu) {
      menu = newElement('div', { id: UI_AG_PROJECT_ACTION_MENU, 'role': 'menu', [ATTR_AG_I18N_IGNORE]: '1' });
      bindEvent(menu, 'click', (ev) => {
        const btn = nearest(ev.target, '[data-ag-pm-act]');
        if (!btn || !pState.projectMenuState) return;
        stopEvent(ev);
        const act = readAttr(btn, 'data-ag-pm-act'), cur = pState.projectMenuState, proj = cur.project;
        if (isReadOnlyProject(proj)) return;
        if (act === 'rename') {
          closeProjectActionMenu();
          openRenameProjectModal(proj);
          return;
        }
        if (act === 'reveal') {
          closeProjectActionMenu();
          if (proj.dirPath && rpcReady()) { desktopRpc.host.file.reveal({ dirPath: proj.dirPath, targetPath: proj.dirPath }); }
          return;
        }
        if (act === 'settings') {
          closeProjectActionMenu();
          openNativeProjectSettings(proj);
          return;
        }
        if (act === 'archive') {
          closeProjectActionMenu();
          archiveNativeProject(proj);
          return;
        }
        if (act === 'delete') {
          if (!cur.confirmDelete) {
            cur.confirmDelete = true;
            renderProjectActionMenu();
            return;
          }
          closeProjectActionMenu();
          deleteNativeProject(proj);
        }
      });
      appendNode(document.body, menu);
    }
    const proj = st.project, pm = resolveProjectManagementService();
    const canUpdate = Boolean(!proj.isBuiltin && isCallable(pm?.updateProject));
    const canDelete = Boolean(!proj.isBuiltin && isCallable(pm?.deleteProject));
    const canReveal = Boolean(proj.dirPath && rpcReady());
    const revealLabel = L(`在${FILE_MANAGER_ZH}中显示`, FILE_MANAGER_EN === 'Explorer' ? 'Show in Explorer' : `Reveal in ${FILE_MANAGER_EN}`);
    const delLabel = st.confirmDelete ? L('确认删除？（保留本地文件）', 'Confirm delete? (keeps files)') : L('删除项目', 'Delete project');
    const doc = menu.ownerDocument || document;
    const mkItem = (act, icon, label, extra = {}) =>
      h('button', { doc, type: 'button', className: 'ag-rm-item', 'data-ag-pm-act': act, ...extra }, renderIcon(icon, doc), classSpan(h, 'ag-rm-label', doc, label));
    setChildren(
      menu,
      mkItem('rename', RECENT_RENAME_SVG, L('重命名项目', 'Rename project'), { disabled: !canUpdate }),
      proj.dirPath && mkItem('reveal', RECENT_FOLDER_SVG, revealLabel, { disabled: !canReveal }),
      mkItem('settings', SVG_PROJ_SETTINGS, L('项目权限设置', 'Project settings'), { disabled: Boolean(proj.isBuiltin) }),
      canUpdate && getRawNativeProjectRecord(proj.id, pm) && mkItem('archive', RECENT_ARCHIVE_SVG, L('归档项目', 'Archive project')),
      classDiv(h, 'ag-rm-sep', doc),
      mkItem('delete', RECENT_TRASH_SVG, delLabel, {
        className: 'ag-rm-item ag-rm-danger', 'data-confirm': st.confirmDelete ? '1' : '0', disabled: !canDelete,
      })
    );
    const menuW = 216, menuH = Math.max(140, menu.offsetHeight || 168), vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const left = Math.min(Math.max(8, st.x), Math.max(8, vw - menuW - 8));
    const top = st.y + menuH > vh - 8 ? Math.max(8, st.y - menuH) : Math.max(8, st.y);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    if (!pState.projectMenuDocBound) {
      bindEvent(document, 'mousedown', onProjectMenuDocDown, true);
      bindEvent(window, 'resize', closeProjectActionMenu);
      pState.projectMenuDocBound = true;
    }
  }

  function openProjectActionMenu(project, x, y, triggerBtn = null) {
    if (!canManage(project)) return;
    closeRecentRowMenu();
    if (pState.projectMenuState && pState.projectMenuState.project && pState.projectMenuState.project.id === project.id && triggerBtn) {
      closeProjectActionMenu();
      return;
    }
    closeProjectActionMenu();
    if (triggerBtn) writeAttr(triggerBtn, ATTR_MENU_OPEN, 'true');
    pState.projectMenuState = { project, x, y, confirmDelete: false };
    renderProjectActionMenu();
  }

  function openRenameProjectModal(project) {
    if (!canManage(project)) return;
    closeProjectsModal();
    rtState.projectsModalState = { kind: 'renameProject', project, name: project.name || '', saving: false, error: '', };
    renderRenameProjectModal();
  }

  function renderRenameProjectModal() {
    if (!rtState.projectsModalState || rtState.projectsModalState.kind !== 'renameProject') return;
    const modalHost = ensureModalHost(rtState, closeProjectsModal);
    const st = rtState.projectsModalState, doc = modalHost.ownerDocument || document;
    setChildren(
      modalHost,
      h(
        'div',
        { doc, className: 'ag-pm-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': L('重命名项目', 'Rename project') },
        classDiv(h, 'ag-pm-hdr', doc,
          classDiv(h, UI_AG_PM_TITLE_WRAP, doc,
            classSpan(h, UI_AG_PM_ICON, doc, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
            h('h2', { doc, className: UI_AG_PM_TITLE }, L('重命名项目', 'Rename project'))
          ),
          modalCloseButton(L, doc)
        ),
        classDiv(h, 'ag-pm-field', doc,
          h('input', {
            doc, id: 'ag-pm-rename-input', className: 'ag-pm-input', type: 'text', value: st.name,
            placeholder: L('输入项目名称…', 'Enter project name…'),
          })
        ),
        st.error && classDiv(h, UI_AG_PM_ERROR, doc, st.error),
        classDiv(h, 'ag-pm-footer', doc,
          actionButton(h, { doc, className: UI_AG_PM_SECONDARY_BTN, 'data-ag-pm-close': 'true' }, L('取消', 'Cancel')),
          actionButton(h, { doc, className: UI_AG_PM_PRIMARY_BTN, 'data-ag-pm-rename-save': 'true', disabled: Boolean(st.saving || !trimText(st.name)) },
            st.saving ? L('保存中…', 'Saving…') : L('保存', 'Save')
          )
        )
      )
    );
    const input = findOne(modalHost, '#ag-pm-rename-input');
    const saveBtn = findOne(modalHost, '[data-ag-pm-rename-save]');
    const doSubmit = async () => {
      const modalRef = rtState.projectsModalState;
      if (!modalRef || modalRef.kind !== 'renameProject' || modalRef.saving) return;
      const nextName = trimText(modalRef.name);
      if (!nextName) return;
      if (nextName === st.project.name) { closeProjectsModal(); return; }
      modalRef.saving = true;
      modalRef.error = '';
      renderRenameProjectModal();
      const res = await renameNativeProject(st.project, nextName);
      if (rtState.disposed || rtState.projectsModalState !== modalRef) return;
      if (res && res.ok) { closeProjectsModal(); } else {
        modalRef.saving = false;
        modalRef.error = L('重命名失败：', 'Rename failed: ') + String((res && res.error) || 'unknown');
        renderRenameProjectModal();
      }
    };
    if (input) {
      input.focus();
      try { input.select(); } catch {}
      bindEvent(input, 'input', () => {
        if (!rtState.projectsModalState || rtState.projectsModalState.kind !== 'renameProject') return;
        rtState.projectsModalState.name = input.value;
        if (saveBtn) saveBtn.disabled = !input.value.trim();
      });
      bindEvent(input, 'keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSubmit(); } });
    }
    bindModalClose(modalHost, closeProjectsModal);
    if (saveBtn) { bindEvent(saveBtn, 'click', () => doSubmit()); }
  }

  function collectNativeProjects({ includeConversations = true } = {}) {
    const { store } = resolveProjectsStoreAndBindings();
    const state = store ? store.getState() : null;
    const rawProjects = state?.sidebarProjects?.projects || null;
    const summaries = includeConversations ? summariesOf(state) : null;
    const indexes = includeConversations ? indexesOf(state) : null;
    const optEpoch = pState.optimisticEpoch || 0, lang = FEAT?.i18n ? 'zh' : 'en', nowArchMs = Date.now();
    const rawProjectsLen = Array.isArray(rawProjects) ? rawProjects.length : 0;
    const slot = includeConversations ? 'full' : 'stub', cached = nativeProjectsMemo[slot];
    if (cached && nowArchMs < cached.expiresAt && cached.rawProjects === rawProjects && cached.rawProjectsLen === rawProjectsLen &&
      cached.summaries === summaries && cached.indexes === indexes && cached.optEpoch === optEpoch && cached.lang === lang) {
      return cached.result;
    }
    const presentRawIds = new Set(), out = [];
    for (const p of (rawProjects || [])) {
      if (!p || !p.id) continue;
      presentRawIds.add(p.id);
      if (p.archived) {
        /* Once Redux reflects archived: true, release optimistic archive mask so un-archiving reappears immediately */
        pState.optimisticallyArchivedProjectIds.delete(p.id);
        continue;
      }
      const optArchTs = pState.optimisticallyArchivedProjectIds.get(p.id);
      if (optArchTs !== undefined) {
        if (nowArchMs - optArchTs < 10000) continue;
        pState.optimisticallyArchivedProjectIds.delete(p.id);
      }
      if (pState.optimisticallyDeletedProjectIds.has(p.id)) continue;
      const rawName = trimText(p.name) || (isReadOnlyProject(p) ? p.id : '');
      if (!rawName || rawName === 'swarm/swarm_board' || p.id === 'outside-of-project') continue;
      const identity = projectIdentity(p);
      if (identity.remoteProjectId === 'outside-of-project') continue;
      const isCliProject = (identity.remoteProjectId || p.id) === 'default-cli-project';
      const optName = pState.optimisticProjectNames.get(p.id);
      if (optName && optName === rawName) pState.optimisticProjectNames.delete(p.id);
      const name = isCliProject ? L('CLI 项目', 'CLI Project') : optName || rawName;
      const base = { ...identity, name, isCliProject, isBuiltin: isCliProject };
      if (!identity.isRemoteHost) {
        const { dirPath } = identity;
        const needsRecord = !dirPath && !asList(p.folderUris).some(u => /^https?:\/\//i.test(asText(u)));
        const rawRec = needsRecord && !isCliProject ? getRawNativeProjectRecord(p.id) : null;
        const git = isCliProject ? { remoteUrl: '', remoteLabel: '' } : extractProjectRemoteInfo(p, rawRec);
        Object.assign(base, git, {
          shortPath: formatShortHomePath(dirPath), isRemote: Boolean(!dirPath && git.remoteUrl),
          isVirtual: !dirPath && !git.remoteUrl,
        });
      }
      out.push(base);
    }
    for (const delId of pState.optimisticallyDeletedProjectIds) {
      if (!presentRawIds.has(delId)) pState.optimisticallyDeletedProjectIds.delete(delId);
    }
    let expiresAt = Infinity;
    for (const ts of pState.optimisticallyArchivedProjectIds.values()) {
      if (ts + 10000 < expiresAt) expiresAt = ts + 10000;
    }
    if (!includeConversations) {
      nativeProjectsMemo[slot] = { rawProjects, rawProjectsLen, summaries, indexes, optEpoch, lang, expiresAt, result: out };
      return out;
    }
    const sumIndex = indexConversations(state, out);
    for (const base of out) {
      const chats = collectProjectConversations(base, state, sumIndex);
      const runningChats = [];
      let waitingCount = 0, runningCount = 0, unreadCount = 0;
      let latestChat = null;
      for (const ch of chats) {
        if (ch.waiting) waitingCount += 1;
        if (ch.running) {
          runningCount += 1;
          runningChats.push({ id: ch.id, title: ch.title, subkind: ch.runningSubkind || 'orbit', detail: ch.runningDetail || '' });
        }
        if (ch.unread) unreadCount += 1;
        if (!latestChat || (ch.lastSec || 0) > (latestChat.lastSec || 0)) latestChat = ch;
      }
      const distinctRunKinds = new Set(runningChats.map((r) => r.subkind).filter(Boolean));
      const runningSubkind =
        runningCount > 0 ? (pickDominantRunningSubkind ? pickDominantRunningSubkind(distinctRunKinds) : 'orbit') : '';
      const runningMixed = distinctRunKinds.size > 1;
      const statusKind =
        waitingCount > 0
          ? 'pending'
          : runningCount > 0 ? 'running' : unreadCount > 0 ? 'unread' : chats.length === 0 ? 'empty' : 'idle';
      Object.assign(base, {
        chats, chatCount: chats.length, lastSec: latestChat ? latestChat.lastSec : 0, latestChat, waitingCount,
        runningCount, runningSubkind, runningMixed, runningChats, unreadCount, statusKind,
      });
    }
    nativeProjectsMemo[slot] = { rawProjects, rawProjectsLen, summaries, indexes, optEpoch, lang, expiresAt, result: out };
    return out;
  }

  async function saveProjectContextDelta(project, mutator) {
    if (isReadOnlyProject(project)) return { ok: false, error: 'remote_project_read_only' };
    if (!project?.dirPath || !rpcReady()) { return { ok: false, error: 'unavailable' }; }
    const dirKey = project.dirPath;
    const prevTail = pState.projectsContextQueueByDir.get(dirKey) || Promise.resolve();
    const runTask = async () => {
      if (rtState.disposed) return { ok: false, error: 'disposed' };
      pState.projectsContextBusy = true;
      try {
        let cur = pState.projectsContextMap[dirKey];
        if (!cur || !cur.ok) { cur = await desktopRpc.project.context.read({ dirPath: dirKey }); }
        /* Never submit a full replacement save if current context failed to load (prevents wiping attachments/instructions) */
        if (!cur || !cur.ok) {
          const errMsg = (cur && cur.error) || 'context_read_failed';
          showProjectsFloatingNotice(
            L(`读取项目上下文失败（${errMsg}），已中止保存以防丢失现有文件。`, `Failed to load project context (${errMsg}); save aborted to protect existing files.`)
          );
          return { ok: false, error: errMsg };
        }
        const existingFiles = asList(cur.files).map((f) => ({
          action: 'keep', relPath: f.relPath, name: f.name, absPath: f.absPath,
        }));
        const existingFolders = asList(cur.extraFolders).map((f) => ({ name: f.name, absPath: f.absPath }));
        const draft = { instructions: cur.instructions || '', files: existingFiles, extraFolders: existingFolders };
        const updated =
          isCallable(mutator)
            ? mutator(draft)
            : mutator && typeof mutator === 'object' ? Object.assign({}, draft, mutator) : null;
        if (!updated) return { ok: true, skipped: true };
        const saved = await desktopRpc.project.context.save(
          {
            dirPath: dirKey, instructions: updated.instructions,
            files: updated.files.map((x) =>
              x.action === 'keep'
                ? { action: 'keep', relPath: x.relPath, name: x.name }
                : x.action === 'add'
                  ? { action: 'add', sourcePath: x.sourcePath, name: x.name }
                  : { action: 'addContent', name: x.name, base64: x.base64 }
            ),
            extraFolders: updated.extraFolders
          },
          { timeoutMs: 30000 }
        );
        if (!rtState.disposed && saved && saved.ok) {
          pState.projectsContextMap[dirKey] = saved;
          if (rtState.projectsViewOpen) renderProjectsView();
          invalidateOverviewSnapshotCache();
        }
        return saved || { ok: false, error: 'save_failed' };
      } finally { pState.projectsContextBusy = false; }
    };
    const nextPromise = prevTail.catch(() => {}).then(runTask);
    pState.projectsContextQueueByDir.set(dirKey, nextPromise);
    nextPromise.finally(() => {
      if (pState.projectsContextQueueByDir.get(dirKey) === nextPromise) { pState.projectsContextQueueByDir.delete(dirKey); }
    });
    return nextPromise;
  }

  async function saveFilesDeltaForProject(project, mutator) {
    return saveProjectContextDelta(project, (draft) => {
      const nextFiles = mutator(draft.files);
      if (!nextFiles) return null;
      return Object.assign({}, draft, { files: nextFiles });
    });
  }

  async function pickAndAddFolderToProject(project) {
    if (isReadOnlyProject(project) || !project?.dirPath || !rpcReady()) return;
    const picked = await desktopRpc.host.folder.pick();
    if (rtState.disposed || !picked || !picked.ok || picked.canceled || !picked.folderPath) return;
    const fp = picked.folderPath;
    if (fp === project.dirPath) {
      pState.projectSelectedFolderPath = fp;
      pState.projectFolderDropdownOpen = false;
      if (rtState.projectsViewOpen) renderProjectsView();
      return;
    }
    await saveProjectContextDelta(project, (draft) => {
      const next = draft.extraFolders.slice();
      if (!next.some((f) => f.absPath === fp)) {
        next.push({ name: picked.name || fp.split(/[\\/]/).pop() || fp, absPath: fp });
      }
      return Object.assign({}, draft, { extraFolders: next });
    });
    pState.projectSelectedFolderPath = fp;
    pState.projectFolderDropdownOpen = false;
    if (rtState.projectsViewOpen) renderProjectsView();
  }

  async function removeExtraFolderFromProject(project, absPath) {
    if (!project || isReadOnlyProject(project) || !absPath) return;
    if (pState.projectSelectedFolderPath === absPath) pState.projectSelectedFolderPath = project.dirPath;
    await saveProjectContextDelta(project, (draft) =>
      Object.assign({}, draft, { extraFolders: draft.extraFolders.filter((f) => f.absPath !== absPath) })
    );
  }

  function openInstantNativeFilePicker(project) {
    if (isReadOnlyProject(project) || !project?.dirPath || !document.body) return;
    const input = newElement('input', { type: 'file' });
    input.multiple = true;
    input.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none';
    appendNode(document.body, input);
    const cleanup = () => { try { input.remove(); } catch {} };
    bindEvent(input, 'change',
      () => {
        const files = input.files;
        cleanup();
        if (!rtState.disposed && files && files.length) { addDroppedFilesToProject(project, files); }
      },
      { once: true }
    );
    bindEvent(input, 'cancel', cleanup, { once: true });
    input.click();
  }

  async function pickAndAddFilesToProject(project) {
    if (isReadOnlyProject(project) || !project?.dirPath) return;
    const en = window.electronNative;
    if (isCallable(en?.getPathForFile)) { openInstantNativeFilePicker(project); return; }
    if (rpcReady()) {
      const picked = await desktopRpc.host.files.pick();
      if (rtState.disposed) return;
      if (picked && picked.ok) {
        if (!isArray(picked.paths) || !picked.paths.length) return;
        await saveFilesDeltaForProject(project, (ops) => {
          const next = ops.slice();
          for (const p of picked.paths) {
            if (!next.some((x) => x.absPath === p || x.sourcePath === p)) {
              next.push({ action: 'add', sourcePath: p, name: p.split(/[\\/]/).pop() || p });
            }
          }
          return next;
        });
        return;
      }
    }
    openInstantNativeFilePicker(project);
  }

  async function addDroppedFilesToProject(project, fileList) {
    if (isReadOnlyProject(project) || !project?.dirPath || !fileList || !fileList.length) return;
    const en = window.electronNative, additions = [];
    for (const f of Array.from(fileList)) {
      if (!f) continue;
      let realPath = '';
      if (isCallable(en?.getPathForFile)) { try { realPath = en.getPathForFile(f) || ''; } catch {} }
      if (!realPath && isString(f.path) && f.path) realPath = f.path;
      if (realPath) { additions.push({ action: 'add', sourcePath: realPath, name: f.name || realPath.split(/[\\/]/).pop() }); } else if (typeof FileReader !== 'undefined' && f.size <= 25 * 1024 * 1024) {
        const b64 = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => {
            const s = asText(reader.result), i = s.indexOf(',');
            resolve(i >= 0 ? s.slice(i + 1) : '');
          };
          reader.onerror = () => resolve('');
          reader.readAsDataURL(f);
        });
        if (b64) additions.push({ action: 'addContent', name: f.name, base64: b64 });
      }
    }
    if (!additions.length) return;
    await saveFilesDeltaForProject(project, (ops) => {
      const next = ops.slice();
      for (const item of additions) {
        const p = item.sourcePath;
        if (p && next.some((x) => x.absPath === p || x.sourcePath === p)) continue;
        next.push(item);
      }
      return next;
    });
  }

  async function removeFileFromProject(project, relPath) {
    if (!project || isReadOnlyProject(project) || !relPath) return;
    await saveFilesDeltaForProject(project, (ops) => ops.filter((x) => x.relPath !== relPath));
  }

  async function refreshProjectsContexts(projects) {
    const local = projects.filter(p => !isReadOnlyProject(p));
    if (!local.length || !rpcReady()) return;
    const paths = local.map(p => p.dirPath).filter(Boolean);
    const projectIds = local.map(p => p.id).filter(Boolean);
    if (!paths.length && !projectIds.length) return;
    const res = await desktopRpc.project.context.list({ paths, projectIds });
    if (rtState.disposed || !res || !res.ok) return;
    if (res.contexts) pState.projectsContextMap = Object.assign({}, pState.projectsContextMap, res.contexts);
    if (res.projectMtimes) pState.projectsNativeMtimeMap = Object.assign({}, pState.projectsNativeMtimeMap, res.projectMtimes);
    if (rtState.projectsViewOpen) renderProjectsView();
  }

  function collectNativeProjectStubs() { return collectNativeProjects({ includeConversations: false }); }

  return {
    clearNewProjectWatcher, decodeFileUriToPath, formatShortHomePath, formatProjectTimeAgo,
    resolveProjectsStoreAndBindings, collectProjectConversations, resolveProjectManagementService,
    getRawNativeProjectRecord, renameNativeProject, archiveNativeProject, deleteNativeProject, openNativeProjectSettings,
    closeProjectActionMenu, renderProjectActionMenu, openProjectActionMenu, openRenameProjectModal,
    renderRenameProjectModal, collectNativeProjects, collectNativeProjectStubs, saveProjectContextDelta,
    saveFilesDeltaForProject, pickAndAddFolderToProject, removeExtraFolderFromProject, openInstantNativeFilePicker,
    pickAndAddFilesToProject, addDroppedFilesToProject, removeFileFromProject, refreshProjectsContexts,
  };
}
