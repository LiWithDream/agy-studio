/**
 * Projects Detail Cockpit Renderer & Event Binder (#ag-claude-projects-view detail mode).
 * Extracted verbatim from projects/index.mjs to keep modules well under the 2,000-line ceiling.
 */
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, setChildren, renderIcon } from '../../core/dom-svg.mjs';

export function createProjectDetailView(projectCtx, deps = {}) {
  const {
    FEAT,
    L,
    later,
    pState,
    ICONS = {},
    modelApi = {},
    hasDroppedContextPayload,
    extractDroppedContextMentions,
    attachConversationDragTransfer,
    attachFileDragTransfer,
  } = projectCtx;
  const {
    SVG_CLAUDE_PROJECTS_ICON,
    SVG_PROJ_CHEVRON,
    SVG_PROJ_SEND_ARROW,
    SVG_PROJ_PLUS,
    SVG_PROJ_EDIT,
  } = ICONS;
  const {
    buildReduxModelSelectorApi,
    discoverModelSelectorApi,
    formatProjectComposerModelParts,
  } = modelApi;
  const {
    formatShortHomePath,
    formatProjectTimeAgo,
    closeProjectActionMenu,
    openProjectActionMenu,
    pickAndAddFolderToProject,
    removeExtraFolderFromProject,
    pickAndAddFilesToProject,
    addDroppedFilesToProject,
    removeFileFromProject,
    getProjectMentionMap,
    closePdMentionMenu,
    renderPdMentionPopover,
    syncPdMentionPills,
    getProjectMediaList,
    extractComposerImageFiles,
    stagePdComposerImageFiles,
    syncPdMediaStrip,
    movePdMentionSelection,
    applyPdMentionSelection,
    appendDroppedMentionsToPdComposer,
    openUrlAtTextareaCaret,
    updatePdMentionMenuForInput,
    openProjectInstructionsModal,
    runProjectScheduledTask,
    deleteProjectScheduledTaskFromUi,
    openProjectScheduledModal,
    fetchProjectWorkspaceStatus,
    bindProjectWorkspaceEvents,
    formatInstructionsPreview,
    buildTopbar,
    buildProjectHero,
    buildWorkspacePulseSection,
    buildCockpitGovernanceCard,
    bindCockpitGovernanceEvents,
    buildQuickActionsStrip,
    buildRecentsHeader,
    buildDetailChats,
    buildDetailFiles,
    buildDetailScheduled,
    buildFolderMenu,
    suggestionsUi,
    renderProjectsView,
    enterProjectWorkspace,
    startNewChatInProject,
    togglePdModelMenu,
    openConversationFromProject,
    showProjectsFloatingNotice,
    closeProjectsView,
  } = deps;

  function renderProjectDetailView(el, project, allProjects = []) {
    const hasLocalDir = Boolean(project.dirPath);
    const ctx = hasLocalDir ? pState.projectsContextMap[project.dirPath] : null;
    const activeWtPath = hasLocalDir ? (pState.pdActiveWorktreeByProj[project.dirPath] || '') : '';
    const wsStatusKey = hasLocalDir ? (activeWtPath ? `${project.dirPath}::${activeWtPath}` : project.dirPath) : '';
    const wsStatus = hasLocalDir
      ? (pState.projectsWorkspaceStatusMap[wsStatusKey] || pState.projectsWorkspaceStatusMap[project.dirPath] || null)
      : null;
    const isLoadingWs = Boolean(
      hasLocalDir && (pState.projectsWorkspaceBusyDirs.has(wsStatusKey) || pState.projectsWorkspaceBusyDirs.has(project.dirPath))
    );
    const instructions = ctx && typeof ctx.instructions === 'string' ? ctx.instructions.trim() : '';
    const files = ctx && Array.isArray(ctx.files) ? ctx.files : [];
    const extraFolders = ctx && Array.isArray(ctx.extraFolders) ? ctx.extraFolders : [];
    const allFolders = hasLocalDir
      ? [
          { name: project.name, absPath: project.dirPath, primary: true },
          ...extraFolders.map((f) => ({ name: f.name || f.absPath.split(/[\\/]/).pop(), absPath: f.absPath, primary: false }))
        ]
      : [];
    const activeFolder = allFolders.length
      ? allFolders.find((f) => f.absPath === pState.projectSelectedFolderPath) || allFolders[0]
      : { name: project.name, absPath: '', primary: true };
    const folderTriggerLabel =
      extraFolders.length > 0 && activeFolder.primary
        ? FEAT.i18n
          ? `${activeFolder.name}（+${extraFolders.length} 个文件夹）`
          : `${activeFolder.name} (+${extraFolders.length})`
        : activeFolder.name;

    const modelParts = formatProjectComposerModelParts(buildReduxModelSelectorApi() || discoverModelSelectorApi());

    const doc = el.ownerDocument || document;
    const chatQueryRaw = pState.projectChatSearchQuery || '';
    const chatsNodes = buildDetailChats({
      project,
      hasLocalDir,
      wsStatus,
      instructions,
      filesCount: files.length,
      chatQueryRaw,
      formatProjectTimeAgo,
    });

    const agentsFilePath = hasLocalDir ? `${String(project.dirPath).replace(/[\\/]+$/, '')}/AGENTS.md` : '';
    const instPreview = instructions ? formatInstructionsPreview(instructions) : null;
    const instBodyNode = instPreview?.node
      ? instPreview.node
      : h('div', { doc, className: 'ag-pd-card-muted' }, L('编写项目指令，保存后直接生成或更新项目根目录下的 AGENTS.md', 'Write project instructions — saved directly to root AGENTS.md'));

    const filesBodyNode = buildDetailFiles({ files });
    const scheduledTasks = ctx && Array.isArray(ctx.scheduledTasks) ? ctx.scheduledTasks : [];
    const scheduledBodyNodes = buildDetailScheduled({ scheduledTasks });
    const folderMenuNode = buildFolderMenu({ allFolders, activeFolder });

    const prevFmSearch = el.querySelector('#ag-pd-fm-search-input');
    const hadFmFocus = prevFmSearch && document.activeElement === prevFmSearch;
    const fmSelStart = hadFmFocus ? prevFmSearch.selectionStart : null;

    const prevChatSearch = el.querySelector('#ag-pd-chat-search');
    const hadChatSearchFocus = prevChatSearch && document.activeElement === prevChatSearch;
    const chatSelStart = hadChatSearchFocus ? prevChatSearch.selectionStart : null;

    const prevComp = el.getAttribute('data-ag-pd-proj-id') === project.id ? el.querySelector('#ag-pd-composer-input') : null;
    const hadCompFocus = Boolean(prevComp && document.activeElement === prevComp);
    const compSelStart = hadCompFocus ? prevComp.selectionStart : null;
    const compSelEnd = hadCompFocus ? prevComp.selectionEnd : null;
    if (prevComp) {
      if (prevComp.value) pState.projectComposerDrafts.set(project.id, prevComp.value);
      else pState.projectComposerDrafts.delete(project.id);
    }
    const savedDraft = pState.projectComposerDrafts.get(project.id) || '';
    el.setAttribute('data-ag-pd-proj-id', project.id);

    const topbarNode = buildTopbar({ project, allProjects });
    const heroNode = buildProjectHero({
      project,
      wsStatus,
      hasLocalDir,
      shortPath: hasLocalDir ? formatShortHomePath(project.dirPath) : '',
    });
    const governanceCardNode = buildCockpitGovernanceCard
      ? buildCockpitGovernanceCard({ project, wsStatus, hasLocalDir })
      : null;
    const repoSectionNode = buildWorkspacePulseSection({
      project,
      hasLocalDir,
      wsStatus,
      isLoading: isLoadingWs,
    });
    const aiSuggestionsState = hasLocalDir ? (pState.projectSuggestionsMap[project.dirPath] || null) : null;
    const isLoadingAi = Boolean(hasLocalDir && pState.projectSuggestionsBusyDirs.has(project.dirPath));
    const isLoadingLearn = Boolean(pState.projectLearnBusyIds?.has(project.id));
    const quickStripNode = buildQuickActionsStrip({
      project,
      hasLocalDir,
      wsStatus,
      instructions,
      aiSuggestionsState,
      isLoadingAi,
      isLoadingLearn,
    });
    const pdChatIds = (Array.isArray(project.chats) ? project.chats : []).map((c) => c && c.id).filter(Boolean);

    setChildren(
      el,
      topbarNode,
      h(
        'div',
        { doc, className: 'ag-pd-shell' },
        h(
          'div',
          { doc, className: 'ag-pd-columns' },
          h(
            'div',
            { doc, className: 'ag-pd-left' },
            heroNode,
            h(
              'div',
              { doc, className: 'ag-pd-composer-anchor' },
              h(
                'div',
                { doc, className: 'ag-pd-composer-wrap' },
                h(
                  'div',
                  { doc, className: 'ag-pd-composer-box', 'data-ag-pd-composer-box': 'true' },
                  h('div', { doc, id: 'ag-pd-media-strip', className: 'ag-pd-media-strip', style: { display: 'none' } }),
                  h('div', { doc, id: 'ag-pd-mention-pills', className: 'ag-pd-mention-pills', style: { display: 'none' } }),
                  h(
                    'textarea',
                    {
                      doc,
                      id: 'ag-pd-composer-input',
                      className: 'ag-pd-composer-input',
                      rows: '2',
                      value: savedDraft,
                      placeholder: L('想在这个项目里处理什么？（输入 @ 引用，支持直接粘贴图片）', 'What would you like to work on? (Type @ to mention, paste images directly)'),
                    },
                    savedDraft
                  ),
                  h(
                    'div',
                    { doc, className: 'ag-pd-composer-foot' },
                    hasLocalDir
                      ? h('button', { doc, type: 'button', className: 'ag-pd-composer-add', 'data-ag-pd-composer-add': 'true', title: L('添加参考文件到本项目', 'Add context files to project'), 'aria-label': L('添加参考文件', 'Add files') }, renderIcon(SVG_PROJ_PLUS, doc))
                      : h('span', { doc }),
                    h(
                      'div',
                      { doc, className: 'ag-pd-composer-right' },
                      h(
                        'button',
                        { doc, type: 'button', id: 'ag-pd-model-btn', className: 'ag-pd-model-btn', 'data-ag-pd-model-trigger': 'true', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
                        h('span', { doc, className: 'ag-pd-model-name' }, modelParts.name),
                        h('span', { doc, className: 'ag-pd-model-effort', ...(modelParts.effort ? {} : { style: { display: 'none' } }) }, modelParts.effort || ''),
                        h('span', { doc, className: 'ag-pd-model-chev' }, renderIcon(SVG_PROJ_CHEVRON, doc))
                      ),
                      h('button', { doc, type: 'button', className: 'ag-pd-send-btn', 'data-ag-pd-send': 'true', 'aria-label': L('发送', 'Send'), disabled: true }, renderIcon(SVG_PROJ_SEND_ARROW, doc))
                    )
                  )
                ),
                hasLocalDir
                  ? h(
                      'div',
                      { doc, className: 'ag-pd-folder-bar' },
                      h(
                        'button',
                        { doc, type: 'button', className: 'ag-pd-folder-trigger', 'data-ag-pd-folder-toggle': 'true', 'data-open': pState.projectFolderDropdownOpen ? 'true' : 'false', title: activeFolder.absPath },
                        h('span', { doc, className: 'ag-pd-folder-strip-icon' }, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
                        h('span', { doc, className: 'ag-pd-folder-strip-path' }, folderTriggerLabel),
                        h('span', { doc, className: 'ag-pd-folder-chevron' }, renderIcon(SVG_PROJ_CHEVRON, doc))
                      )
                    )
                  : h(
                      'div',
                      { doc, className: 'ag-pd-folder-bar' },
                      h(
                        'span',
                        { doc, className: 'ag-pd-virtual-note' },
                        renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc),
                        h('span', { doc }, project.isCliProject ? L('终端 CLI 会话分组（未绑定本地文件夹）', 'CLI session container (no local folder)') : L('未绑定本地文件夹', 'No local folder linked'))
                      )
                    )
              ),
              hasLocalDir && folderMenuNode,
              h('div', { doc, id: 'ag-pd-mention-popover', className: 'ag-pd-mention-popover', role: 'listbox', 'data-open': 'false' })
            ),
            quickStripNode,
            h(
              'div',
              { doc, className: 'ag-pd-recents' },
              buildRecentsHeader({ totalCount: project.chats.length, query: chatQueryRaw }),
              h('div', { doc, className: 'ag-pd-chat-list' }, chatsNodes)
            )
          ),
          h(
            'aside',
            { doc, className: 'ag-pd-right' },
            h(
              'div',
              { doc, className: 'ag-pd-sidecard' },
              h(
                'div',
                { doc, className: 'ag-pd-section', ...(hasLocalDir ? { 'data-ag-pd-inst-sec': 'true' } : {}) },
                h(
                  'div',
                  { doc, className: 'ag-pd-sec-hdr' },
                  h(
                    'span',
                    { doc, className: 'ag-pd-sec-title' },
                    `${L('项目指令', 'Instructions')} `,
                    h('span', { doc, className: 'ag-pd-sec-file-tag', ...(agentsFilePath ? { title: agentsFilePath } : {}) }, 'AGENTS.md'),
                    instPreview && h('span', { doc, className: 'ag-pd-sec-file-tag' }, `${instPreview.lineCount} ${L('行', 'L')}`)
                  ),
                  hasLocalDir &&
                    h('button', { doc, type: 'button', className: 'ag-pd-sec-btn', 'data-ag-pd-edit-inst': 'true', 'aria-label': L('编辑 AGENTS.md', 'Edit AGENTS.md') }, renderIcon(instructions ? SVG_PROJ_EDIT : SVG_PROJ_PLUS, doc))
                ),
                hasLocalDir
                  ? instBodyNode
                  : h('div', { doc, className: 'ag-pd-card-muted' }, L('该分组无对应本地文件夹，暂不支持写入项目级 AGENTS.md。', 'Virtual container without a local folder.'))
              ),
              governanceCardNode,
              repoSectionNode,
              h(
                'div',
                { doc, className: `ag-pd-section${hasLocalDir ? ' ag-pd-drop-sec' : ''}`, ...(hasLocalDir ? { 'data-ag-pd-ctx-drop': 'true' } : {}) },
                h(
                  'div',
                  { doc, className: 'ag-pd-sec-hdr' },
                  h('span', { doc, className: 'ag-pd-sec-title' }, L('参考文件', 'Context')),
                  hasLocalDir && h('button', { doc, type: 'button', className: 'ag-pd-sec-btn', 'data-ag-pd-add-files': 'true', 'aria-label': L('添加参考文件', 'Add context files') }, renderIcon(SVG_PROJ_PLUS, doc))
                ),
                hasLocalDir
                  ? filesBodyNode
                  : h('div', { doc, className: 'ag-pd-card-muted' }, L('仅绑定本地文件夹的项目支持添加参考文件。', 'Available for projects linked to a local folder.'))
              ),
              h(
                'div',
                { doc, className: 'ag-pd-section', 'data-ag-pd-sched-sec': 'true' },
                h(
                  'div',
                  { doc, className: 'ag-pd-sec-hdr' },
                  h('span', { doc, className: 'ag-pd-sec-title' }, L('定时任务', 'Scheduled')),
                  hasLocalDir && h('button', { doc, type: 'button', className: 'ag-pd-sec-btn', 'data-ag-pd-add-sched': 'true', 'aria-label': L('创建定时任务', 'Create scheduled task') }, renderIcon(SVG_PROJ_PLUS, doc))
                ),
                hasLocalDir
                  ? scheduledBodyNodes
                  : h('div', { doc, className: 'ag-pd-card-muted' }, L('仅绑定本地文件夹的项目支持创建项目定时任务。', 'Available for projects linked to a local folder.'))
              )
            ),
            h('div', { doc, id: 'agy-pd-usage-slot', 'data-maga-own': '1', 'data-ag-pd-proj-id': project.id, 'data-ag-pd-chat-ids': pdChatIds.join(',') })
          )
        )
      )
    );

    const backBtn = el.querySelector('[data-ag-pd-back]');
    if (backBtn) {
      backBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeProjectActionMenu();
        closePdMentionMenu();
        pState.activeProjectId = null;
        pState.projectChatSearchQuery = '';
        pState.projectFolderDropdownOpen = false;
        pState.projectFolderSearch = '';
        pState.projectSelectedFolderPath = '';
        pState.pdDirtyExpanded = false;
        pState.pdExpandedCommitHash = '';
        pState.pdBreadcrumbMenuOpen = false;
        renderProjectsView();
      });
    }

    bindProjectWorkspaceEvents({
      el,
      project,
      hadChatSearchFocus,
      chatSelStart,
      onSwitchProject: (nextId) => {
        const nextProj = (allProjects || []).find((p) => p.id === nextId);
        if (nextProj) enterProjectWorkspace(nextProj);
      },
    });

    bindCockpitGovernanceEvents?.({
      el,
      project,
      onRefreshStatus: (wtPath, force) => fetchProjectWorkspaceStatus(project.dirPath, { worktreePath: wtPath, force }),
      startNewChatInProject,
    });

    const pdTitleRow = el.querySelector('.ag-pd-title-row');
    if (pdTitleRow && !project.isBuiltin) {
      pdTitleRow.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openProjectActionMenu(project, e.clientX, e.clientY);
      });
    }

    const pdMoreBtn = el.querySelector('[data-ag-pd-proj-menu]');
    if (pdMoreBtn && !project.isBuiltin) {
      pdMoreBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const r = pdMoreBtn.getBoundingClientRect();
        openProjectActionMenu(project, Math.max(8, Math.round(r.right - 216)), Math.round(r.bottom + 6), pdMoreBtn);
      });
    }

    const folderToggleBtn = el.querySelector('[data-ag-pd-folder-toggle]');
    if (folderToggleBtn) {
      folderToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pState.projectFolderDropdownOpen = !pState.projectFolderDropdownOpen;
        if (!pState.projectFolderDropdownOpen) pState.projectFolderSearch = '';
        renderProjectsView();
      });
    }

    const fmSearchInput = el.querySelector('#ag-pd-fm-search-input');
    if (fmSearchInput) {
      if (hadFmFocus) {
        fmSearchInput.focus();
        if (typeof fmSelStart === 'number') {
          try {
            fmSearchInput.setSelectionRange(fmSelStart, fmSelStart);
          } catch {}
        }
      }
      fmSearchInput.addEventListener('input', () => {
        pState.projectFolderSearch = fmSearchInput.value || '';
        renderProjectsView();
      });
    }

    el.querySelectorAll('[data-ag-pd-select-folder]').forEach((item) => {
      item.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        pState.projectSelectedFolderPath = item.getAttribute('data-ag-pd-select-folder') || project.dirPath;
        pState.projectFolderDropdownOpen = false;
        pState.projectFolderSearch = '';
        renderProjectsView();
      });
    });

    el.querySelectorAll('[data-ag-pd-add-folder]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        pickAndAddFolderToProject(project);
      });
    });

    el.querySelectorAll('[data-ag-pd-rm-folder]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        removeExtraFolderFromProject(project, b.getAttribute('data-ag-pd-rm-folder'));
      });
    });

    const compAddBtn = el.querySelector('[data-ag-pd-composer-add]');
    if (compAddBtn) {
      compAddBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pickAndAddFilesToProject(project);
      });
    }

    const compBox = el.querySelector('[data-ag-pd-composer-box]');
    const compInput = el.querySelector('#ag-pd-composer-input');
    const sendBtn = el.querySelector('[data-ag-pd-send]');
    const dispatchPrompt = () => {
      const raw = ((compInput && compInput.value) || '').trim();
      const mediaArr = (getProjectMediaList(project.id, false) || []).slice();
      if (!raw && !mediaArr.length) return;
      const mMap = getProjectMentionMap(project.id, false);
      const mentionEntries = mMap ? [...mMap.values()] : [];
      const rollbackDraft = { raw, mentionEntries: mentionEntries.slice(), mediaArr: mediaArr.slice() };
      if (compInput) compInput.value = '';
      pState.projectComposerDrafts.delete(project.id);
      pState.projectComposerMedia.delete(project.id);
      if (mMap) mMap.clear();
      closePdMentionMenu();
      const finalPrompt =
        activeFolder && !activeFolder.primary && activeFolder.absPath
          ? raw
            ? `[${L('关联文件夹', 'Linked folder')}: ${activeFolder.absPath}]\n${raw}`
            : `[${L('关联文件夹', 'Linked folder')}: ${activeFolder.absPath}]`
          : raw;
      startNewChatInProject(project, finalPrompt, mentionEntries, mediaArr, rollbackDraft);
    };
    if (compInput && sendBtn) {
      if (compInput.value !== savedDraft) compInput.value = savedDraft;
      const syncSend = () => {
        if (compInput.value) pState.projectComposerDrafts.set(project.id, compInput.value);
        else pState.projectComposerDrafts.delete(project.id);
        const hasMedia = Boolean((getProjectMediaList(project.id, false) || []).length);
        sendBtn.disabled = !compInput.value.trim() && !hasMedia;
        syncPdMediaStrip(project, () => {
          const stillHasMedia = Boolean((getProjectMediaList(project.id, false) || []).length);
          sendBtn.disabled = !compInput.value.trim() && !stillHasMedia;
        });
        syncPdMentionPills(project, compInput);
        compInput.style.height = 'auto';
        compInput.style.height = `${Math.min(180, Math.max(48, compInput.scrollHeight))}px`;
      };
      syncSend();
      if (hadCompFocus && !hadFmFocus && !hadChatSearchFocus) {
        compInput.focus();
        if (typeof compSelStart === 'number' && typeof compSelEnd === 'number') {
          try {
            compInput.setSelectionRange(compSelStart, compSelEnd);
          } catch {}
        }
      }
      el.querySelectorAll('[data-ag-pd-starter-prompt]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          const tpl = btn.getAttribute('data-ag-pd-starter-prompt') || '';
          compInput.value = tpl;
          syncSend();
          if (e.shiftKey) {
            dispatchPrompt();
            return;
          }
          compInput.focus();
          const len = compInput.value.length;
          try {
            compInput.setSelectionRange(len, len);
          } catch {}
        });
      });
      el.querySelectorAll('[data-ag-pd-ai-sugg-idx]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          const idx = Number(btn.getAttribute('data-ag-pd-ai-sugg-idx'));
          const sugg = project.dirPath ? pState.projectSuggestionsMap[project.dirPath]?.suggestions?.[idx] : null;
          if (!sugg) return;
          suggestionsUi.applySuggestion({
            suggestion: sugg,
            project,
            el,
            compInput,
            syncSend,
            dispatchPrompt,
            shiftKey: Boolean(e.shiftKey),
            onRefreshStatus: (wtPath, force) => fetchProjectWorkspaceStatus(project.dirPath, { worktreePath: wtPath, force }),
          });
        });
      });
      const suggRefreshBtn = el.querySelector('[data-ag-pd-sugg-refresh]');
      if (suggRefreshBtn) {
        suggRefreshBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          suggestionsUi.loadProjectSuggestions(project, { force: true });
        });
      }
      const learnPackBtn = el.querySelector('[data-ag-pd-learn-pack]');
      if (learnPackBtn) {
        learnPackBtn.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (pState.projectLearnBusyIds?.has(project.id)) return;
          if (!desktopRpc.isAvailable()) {
            showProjectsFloatingNotice(L('本地守护进程未连接，无法执行经验提炼。', 'Local daemon disconnected — cannot run Learn Pack scan.'));
            return;
          }
          pState.projectLearnBusyIds?.add(project.id);
          renderProjectsView();
          try {
            const chatInputs = (Array.isArray(project.chats) ? project.chats : [])
              .slice(0, 50)
              .map((c) => ({ id: c.id, title: c.title || '', updatedAt: c.updatedAt || 0 }));
            const res = await desktopRpc.project.learnPack.build({
              projectId: project.id || '',
              projectName: project.name || '',
              dirPath: project.dirPath || '',
              chats: chatInputs,
              days: 14,
              ignoreWatermark: Boolean(e.shiftKey),
              lang: FEAT.i18n ? 'zh' : 'en',
            });
            if (!res?.ok) {
              showProjectsFloatingNotice(`${L('经验提炼扫描失败：', 'Learn Pack scan failed: ')}${res?.error || 'unknown'}`);
              return;
            }
            if (res.empty) {
              showProjectsFloatingNotice(
                res.hasOlderInWindow
                  ? L('上次提炼后暂无新增踩坑记录（按住 Shift 点击可重扫最近 14 天全量对话）', 'No new friction signals since last run (Shift+Click to rescan full 14d window)')
                  : L(
                      `已扫描最近 ${res.scannedChats || 0} 场对话，暂无需要沉淀的命令踩坑或中途纠偏。`,
                      `Scanned ${res.scannedChats || 0} recent chats — no command pivots or mid-chat corrections found.`
                    )
              );
              return;
            }
            const launcher = window.__agClaudeUxBridge?.launchMilestoneHandoffChat;
            if (typeof launcher === 'function') {
              const launchRes = await launcher({
                projectId: project.id || '',
                repoRoot: project.dirPath || '',
                prompt: res.prompt,
                matchToken: '[agy-learn-pack:v1]',
              });
              if (launchRes?.ok && launchRes.newConversationId) {
                desktopRpc.project.learnSession.record({
                  projectId: project.id || '',
                  dirPath: project.dirPath || '',
                  cid: launchRes.newConversationId,
                  packId: res.packId || '',
                  watermarkMs: res.nextWatermarkMs || Date.now(),
                  targetHashes: res.targetHashes || {},
                });
              } else if (!launchRes?.ok) {
                showProjectsFloatingNotice(
                  `${L('经验提炼会话拉起未确认：', 'Learn Pack launch status: ')}${launchRes?.error || launchRes?.status || 'failed'}`
                );
              }
            } else {
              startNewChatInProject(project, res.prompt, [], [], null, {
                onOutcome: (ev) => {
                  if (ev?.phase === 'submitted') {
                    desktopRpc.project.learnSession.record({
                      projectId: project.id || '',
                      dirPath: project.dirPath || '',
                      packId: res.packId || '',
                      watermarkMs: res.nextWatermarkMs || 0,
                      targetHashes: res.targetHashes || {},
                    });
                  }
                },
              });
            }
          } finally {
            pState.projectLearnBusyIds?.delete(project.id);
            if (!rtState.disposed) renderProjectsView();
          }
        });
      }
      if (pState.pdMentionState.open && pState.pdMentionState.projectId === project.id) {
        renderPdMentionPopover();
      }
      compInput.addEventListener('input', () => {
        syncSend();
        updatePdMentionMenuForInput(project, compInput);
      });
      compInput.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey) {
          if (openUrlAtTextareaCaret(compInput)) {
            e.preventDefault();
            return;
          }
        }
        updatePdMentionMenuForInput(project, compInput);
      });
      compInput.addEventListener('paste', (e) => {
        const imgs = extractComposerImageFiles(e.clipboardData);
        if (!imgs.length) return;
        e.preventDefault();
        e.stopPropagation();
        stagePdComposerImageFiles(project, imgs, syncSend);
      });
      if (compBox) {
        compBox.addEventListener('dragover', (e) => {
          const dt = e.dataTransfer;
          if (
            dt &&
            (Array.from(dt.types || []).includes('Files') || hasDroppedContextPayload(dt))
          ) {
            e.preventDefault();
            try {
              dt.dropEffect = 'copy';
            } catch {}
            compBox.setAttribute('data-drag', 'true');
          }
        });
        compBox.addEventListener('dragleave', (e) => {
          if (!compBox.contains(e.relatedTarget)) {
            compBox.removeAttribute('data-drag');
          }
        });
        compBox.addEventListener('drop', (e) => {
          compBox.removeAttribute('data-drag');
          const droppedMentions = extractDroppedContextMentions(e.dataTransfer);
          if (droppedMentions.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            appendDroppedMentionsToPdComposer(project, compInput, droppedMentions);
            return;
          }
          const imgs = extractComposerImageFiles(e.dataTransfer);
          if (!imgs.length) return;
          e.preventDefault();
          e.stopPropagation();
          stagePdComposerImageFiles(project, imgs, syncSend);
        });
      }
      compInput.addEventListener('keydown', (e) => {
        if (pState.pdMentionState.open && !e.isComposing) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            movePdMentionSelection(1);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            movePdMentionSelection(-1);
            return;
          }
          if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
            if (pState.pdMentionState.items.length > 0) {
              e.preventDefault();
              e.stopPropagation();
              applyPdMentionSelection(pState.pdMentionState.activeIndex);
              return;
            }
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closePdMentionMenu();
            return;
          }
        }
        const hasMedia = Boolean((getProjectMediaList(project.id, false) || []).length);
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (compInput.value.trim() || hasMedia)) {
          e.preventDefault();
          dispatchPrompt();
        }
      });
      sendBtn.addEventListener('click', dispatchPrompt);
      const pdModelBtn = el.querySelector('#ag-pd-model-btn');
      if (pdModelBtn) {
        pdModelBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          togglePdModelMenu(pdModelBtn);
        });
      }
    }

    let pdLastDragEndTs = 0;
    el.querySelectorAll('[data-ag-pd-chat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (Date.now() - pdLastDragEndTs < 260) return;
        openConversationFromProject(btn.getAttribute('data-ag-pd-chat'));
      });
      btn.addEventListener('keydown', (e) => {
        if (e.target !== btn) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openConversationFromProject(btn.getAttribute('data-ag-pd-chat'));
        }
      });
      btn.addEventListener('dragstart', (e) => {
        const cid = btn.getAttribute('data-ag-pd-chat');
        const title = btn.getAttribute('data-ag-pd-chat-title') || '';
        attachConversationDragTransfer(e.dataTransfer, cid, title);
        btn.setAttribute('data-dragging', 'true');
      });
      btn.addEventListener('dragend', () => {
        pdLastDragEndTs = Date.now();
        btn.removeAttribute('data-dragging');
      });
    });

    el.querySelectorAll('[data-ag-pd-drag-file]').forEach((row) => {
      row.addEventListener('dragstart', (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-ag-pd-rm-file]')) {
          e.preventDefault();
          return;
        }
        const abs = row.getAttribute('data-ag-pd-drag-file');
        if (!abs) {
          e.preventDefault();
          return;
        }
        attachFileDragTransfer(e.dataTransfer, abs);
      });
    });

    const editInstBtn = el.querySelector('[data-ag-pd-edit-inst]');
    const instSec = el.querySelector('[data-ag-pd-inst-sec]');
    const openInst = () => openProjectInstructionsModal(project);
    if (editInstBtn) editInstBtn.addEventListener('click', (e) => (e.stopPropagation(), openInst()));
    if (instSec) {
      instSec.addEventListener('click', (e) => {
        if (!e.target.closest('button')) openInst();
      });
    }

    const addFilesBtn = el.querySelector('[data-ag-pd-add-files]');
    if (addFilesBtn) {
      addFilesBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pickAndAddFilesToProject(project);
      });
    }

    const dropSec = el.querySelector('[data-ag-pd-ctx-drop]');
    if (dropSec) {
      dropSec.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropSec.setAttribute('data-drag', 'true');
      });
      dropSec.addEventListener('dragleave', () => dropSec.removeAttribute('data-drag'));
      dropSec.addEventListener('drop', (e) => {
        e.preventDefault();
        dropSec.removeAttribute('data-drag');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
          addDroppedFilesToProject(project, e.dataTransfer.files);
        }
      });
    }

    el.querySelectorAll('[data-ag-pd-reveal-file]').forEach((b) => {
      b.addEventListener('click', () => {
        const p = b.getAttribute('data-ag-pd-reveal-file');
        if (p && desktopRpc.isAvailable()) {
          desktopRpc.host.file.reveal({ dirPath: project.dirPath, targetPath: p }, { timeoutMs: 5000 });
        }
      });
    });

    el.querySelectorAll('[data-ag-pd-rm-file]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        removeFileFromProject(project, b.getAttribute('data-ag-pd-rm-file'));
      });
    });

    const addSchedBtn = el.querySelector('[data-ag-pd-add-sched]');
    if (addSchedBtn) {
      addSchedBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openProjectScheduledModal(project, null);
      });
    }

    const schedById = new Map(scheduledTasks.map((t) => [t.id, t]));
    el.querySelectorAll('[data-ag-pd-edit-sched]').forEach((b) => {
      b.addEventListener('click', () => {
        const task = schedById.get(b.getAttribute('data-ag-pd-edit-sched'));
        if (task) openProjectScheduledModal(project, task);
      });
    });

    el.querySelectorAll('[data-ag-pd-run-sched]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const task = schedById.get(b.getAttribute('data-ag-pd-run-sched'));
        if (task) runProjectScheduledTask(project, task);
      });
    });

    el.querySelectorAll('[data-ag-pd-del-sched]').forEach((b) => {
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const task = schedById.get(b.getAttribute('data-ag-pd-del-sched'));
        if (!task) return;
        if (b.getAttribute('data-confirm') !== '1') {
          b.setAttribute('data-confirm', '1');
          b.textContent = task.externalSidecar ? L('确认删官方任务?', 'Delete native?') : L('确认?', 'Confirm?');
          b.style.width = 'auto';
          b.style.padding = '0 6px';
          b.style.fontSize = '11px';
          later(() => {
            if (b.isConnected && b.getAttribute('data-confirm') === '1') {
              b.removeAttribute('data-confirm');
              b.textContent = '×';
              b.style.width = '';
              b.style.padding = '';
              b.style.fontSize = '';
            }
          }, 3500);
          return;
        }
        b.disabled = true;
        const res = await deleteProjectScheduledTaskFromUi(project, task);
        if (res && !res.ok && b.isConnected) {
          b.disabled = false;
          b.removeAttribute('data-confirm');
          b.textContent = '×';
          b.style.width = '';
          b.style.padding = '';
          b.style.fontSize = '';
          showProjectsFloatingNotice(
            L('删除定时任务失败：', 'Failed to delete task: ') + String(res.error || 'unknown')
          );
        }
      });
    });

    const openAutoBtn = el.querySelector('[data-ag-pd-open-automations]');
    if (openAutoBtn) {
      openAutoBtn.addEventListener('click', () => {
        closeProjectsView();
        const autoNav = document.querySelector('[data-testid="automations-button"]');
        if (autoNav) autoNav.click();
      });
    }
  }

  return {
    renderProjectDetailView,
    dispose() {},
  };
}
