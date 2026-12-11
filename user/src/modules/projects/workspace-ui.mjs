/**
 * Projects Detail Cockpit UI builders: Streamlined Topbar with Project Switcher,
 * Hero Header in left column, Interactive Git drawer & commits, Quick Actions strip,
 * Remote Repo links, Clean Markdown preview & Recents filter header.
 */
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, mkSvg, strokeSvg, renderIcon } from '../../core/dom-svg.mjs';
import { renderRunningGlyphEl } from '../sidebar-status.mjs';

export function createProjectWorkspaceUi(ctx) {
  const { L, FILE_MANAGER_ZH, FILE_MANAGER_EN, rtState, pState, pHooks, ICONS, formatRunningStatusTooltip, formatRunningPillText, formatRunningBreakdownTooltip } = ctx;
  const {
    SVG_CLAUDE_PROJECTS_ICON,
    SVG_PROJ_SEARCH_ICON,
    SVG_PROJ_GIT_BRANCH,
    SVG_PROJ_CHEVRON,
    SVG_PROJ_EXTERNAL,
    SVG_PROJ_FOLDER_OPEN,
    SVG_PROJ_FOLDER_ADD,
    SVG_PROJ_REFRESH,
    RECENT_PIN_SVG,
    RECENT_MORE_SVG,
  } = ICONS;

  const iconAiSparkle = () =>
    mkSvg({ width: 12, height: 12, viewBox: '0 0 16 16', fill: 'currentColor' }, [
      'M8 1.25c.32 0 .59.22.66.53l.74 3.23c.2.88.88 1.56 1.76 1.76l3.23.74a.68.68 0 0 1 0 1.32l-3.23.74a2.4 2.4 0 0 0-1.76 1.76l-.74 3.23a.68.68 0 0 1-1.32 0l-.74-3.23a2.4 2.4 0 0 0-1.76-1.76l-3.23-.74a.68.68 0 0 1 0-1.32l3.23-.74a2.4 2.4 0 0 0 1.76-1.76l.74-3.23c.07-.31.34-.53.66-.53z',
    ]);
  const iconCardChatTiny = () =>
    strokeSvg(12, ['M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.2l-3.2 2.4V11.5h-.5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z'], { 'stroke-width': '1.4' }, '0 0 16 16');
  const iconRepoChev = () =>
    strokeSvg(10, ['M4.5 2.5L8 6L4.5 9.5'], { class: 'ag-pd-repo-chev', 'stroke-width': '1.5' }, '0 0 12 12');
  const PROJECT_TONES = ['indigo', 'blue', 'teal', 'amber', 'rose', 'violet'];

  function pickProjectTone(p) {
    const seed = String((p && (p.id || p.name)) || 'project');
    let h = 2166136261;
    for (let i = 0; i < seed.length; i += 1) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return PROJECT_TONES[Math.abs(h) % PROJECT_TONES.length];
  }

  function extractProjectMonogram(name) {
    const s = String(name || '').trim();
    if (!s) return 'P';
    const base = s.includes('/') ? s.split('/').pop().trim() || s : s;
    const m = base.match(/[A-Za-z0-9\u4e00-\u9fff\u3400-\u4dbf]/u);
    return m ? m[0].toUpperCase() : 'P';
  }

  function emitProjectsEvent(name, detail) {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    const Ctor = window.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
    if (!Ctor) return;
    try {
      window.dispatchEvent(detail === undefined ? new Ctor(name) : new Ctor(name, { detail }));
    } catch {}
  }

  function openExternalOrWindow(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (desktopRpc.isAvailable()) {
      desktopRpc.host.url
        .open({ url }, { timeoutMs: 4000 })
        .then((res) => {
          if (!res || !res.ok) {
            try {
              window.open(url, '_blank', 'noopener,noreferrer');
            } catch {}
          }
        });
      return;
    }
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {}
  }

  function encodeLocalFileUri(absPath) {
    const norm = String(absPath || '').replace(/\\/g, '/');
    if (!norm) return '';
    try {
      return ('file://' + encodeURI(norm.startsWith('/') ? norm : '/' + norm)).replace(/[?#]/g, encodeURIComponent);
    } catch {
      return '';
    }
  }

  function buildFileMentionItem(project, relPath) {
    const rel = String(relPath || '').replace(/^[\\/]+/, '').trim();
    if (!project?.dirPath || !rel) return null;
    const base = String(project.dirPath).replace(/[\\/]+$/, '');
    const abs = `${base}/${rel}`;
    const absUri = encodeLocalFileUri(abs);
    const primaryUri = encodeLocalFileUri(project.dirPath);
    if (!absUri) return null;
    const name = rel.split(/[\\/]+/).pop() || rel;
    return {
      kind: 'file',
      label: name,
      desc: rel,
      scopeItem: {
        $typeName: 'exa.codeium_common_pb.ContextScopeItem',
        scopeItem: {
          case: 'file',
          value: {
            $typeName: 'exa.codeium_common_pb.PathScopeItem',
            absoluteUri: absUri,
            workspaceUrisToRelativePaths: primaryUri ? { [primaryUri]: rel } : {},
            numFiles: 0,
          },
        },
      },
    };
  }

  function getWorkflowPolicyRank(wf) {
    if (!wf || typeof wf !== 'object') return 0;
    if (wf.localGuardrailActive) return 3;
    if (wf.gitState === 'ready') return 2;
    if (wf.gitState === 'none') return 1;
    return 0;
  }

  function fetchProjectWorkspaceStatus(dirPath, opts = {}) {
    if (!dirPath || !desktopRpc.isAvailable()) return Promise.resolve(null);
    const force = Boolean(opts && opts.force);
    const worktreePath =
      opts && typeof opts.worktreePath === 'string'
        ? opts.worktreePath
        : pState.pdActiveWorktreeByProj?.[dirPath] || '';
    const statusKey = worktreePath ? `${dirPath}::${worktreePath}` : dirPath;
    const existing = pState.projectsWorkspaceStatusMap[statusKey] || (!worktreePath ? pState.projectsWorkspaceStatusMap[dirPath] : null);
    const now = Date.now();
    if (!force && existing && existing.fetchedAt && now - existing.fetchedAt < 15000) return Promise.resolve(existing);
    if (pState.projectsWorkspaceBusyDirs.has(statusKey)) return Promise.resolve(existing || null);
    pState.projectsWorkspaceBusyDirs.add(statusKey);
    const prevSig = JSON.stringify(existing || null);
    return desktopRpc.project.workspace
      .read({ dirPath, worktreePath, force })
      .then((res) => {
        pState.projectsWorkspaceBusyDirs.delete(statusKey);
        if (rtState.disposed || !res || !res.ok) return res || null;
        pState.projectsWorkspaceStatusMap[statusKey] = res;
        if (res.activeWorktreePath) {
          pState.projectsWorkspaceStatusMap[`${dirPath}::${res.activeWorktreePath}`] = res;
        }
        if (!worktreePath || worktreePath === dirPath || res.activeWorktreePath === dirPath) {
          pState.projectsWorkspaceStatusMap[dirPath] = res;
        }
        if (Array.isArray(res.worktrees) && res.worktrees.length) {
          pState.repoWorktreesMap[dirPath] = {
            ts: Date.now(),
            hasStats: true,
            data: { ok: true, mainDirPath: res.mainDirPath || dirPath, worktrees: res.worktrees },
          };
        }
        if (res.workflowPolicy && typeof res.workflowPolicy === 'object') {
          const nextWf = res.workflowPolicy;
          const prevWf = pState.pdWorkflowPolicyByProj?.[dirPath] || null;
          const responseHasGit = Boolean(res.git || (Array.isArray(res.worktrees) && res.worktrees.length > 0));
          const shouldSkipPolicyWrite =
            (nextWf.gitState === 'unknown' && getWorkflowPolicyRank(prevWf) > 0) ||
            (nextWf.gitState === 'none' && (responseHasGit || getWorkflowPolicyRank(prevWf) >= 2));
          if (!shouldSkipPolicyWrite) {
            pState.pdWorkflowPolicyByProj[dirPath] = nextWf;
          }
        }
        if (rtState.projectsViewOpen && pState.activeProjectId) {
          const active = (pHooks.collectNativeProjects?.() || []).find((p) => p.id === pState.activeProjectId);
          if (active && active.dirPath === dirPath && (force || JSON.stringify(res) !== prevSig)) {
            pHooks.renderProjectsView?.();
          }
        } else if (!rtState.projectsViewOpen && res.workflowPolicy && res.workflowPolicy.gitState !== 'unknown') {
          pHooks.syncConvProjectTopbar?.();
        }
        return res;
      });
  }

  function fetchCommitDetail(dirPath, hash) {
    if (!dirPath || !hash || !desktopRpc.isAvailable()) return;
    const key = `${dirPath}:${hash}`;
    const cached = pState.pdCommitDetailMap[key];
    if (cached && (cached.ok || Date.now() - (cached.ts || 0) <= 5000)) return;
    if (pState.pdCommitBusyKey === key) return;
    pState.pdCommitBusyKey = key;
    desktopRpc.git.commit
      .read({ dirPath, hash })
      .then((res) => {
        if (pState.pdCommitBusyKey === key) pState.pdCommitBusyKey = '';
        if (rtState.disposed) return;
        const mapKeys = Object.keys(pState.pdCommitDetailMap);
        if (!Object.prototype.hasOwnProperty.call(pState.pdCommitDetailMap, key) && mapKeys.length >= 40) {
          delete pState.pdCommitDetailMap[mapKeys[0]];
        }
        pState.pdCommitDetailMap[key] =
          res && res.ok ? res : { ok: false, error: res?.error || 'unavailable', ts: Date.now() };
        if (rtState.projectsViewOpen && pState.pdExpandedCommitHash === hash) {
          pHooks.renderProjectsView?.();
        }
      });
  }

  function bindProjectWorkspaceEvents({ el, project, hadChatSearchFocus, chatSelStart, onSwitchProject }) {
    el.querySelectorAll('[data-ag-pd-open-finder]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (project.dirPath && desktopRpc.isAvailable()) {
          desktopRpc.host.file.reveal(
            { dirPath: project.dirPath, targetPath: project.dirPath, openFolder: true },
            { timeoutMs: 5000 }
          );
        }
      });
      b.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!project.dirPath) return;
        try {
          await navigator.clipboard?.writeText?.(project.dirPath);
          pHooks.showProjectsFloatingNotice?.(L('已复制项目路径', 'Copied project path'));
        } catch {
          pHooks.showProjectsFloatingNotice?.(project.dirPath);
        }
      });
    });

    el.querySelectorAll('[data-ag-pd-open-remote]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const url = b.getAttribute('data-ag-pd-open-remote');
        if (url) openExternalOrWindow(url);
      });
      b.addEventListener('contextmenu', async (e) => {
        const url = b.getAttribute('data-ag-pd-open-remote');
        if (!url) return;
        e.preventDefault();
        e.stopPropagation();
        try {
          await navigator.clipboard?.writeText?.(url);
          pHooks.showProjectsFloatingNotice?.(L('已复制仓库链接', 'Copied repository URL'));
        } catch {
          pHooks.showProjectsFloatingNotice?.(url);
        }
      });
    });

    el.querySelectorAll('[data-ag-pd-toggle-dirty]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pState.pdDirtyExpanded = !pState.pdDirtyExpanded;
        pHooks.renderProjectsView?.();
      });
    });

    el.querySelectorAll('[data-ag-pd-commit-hash]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const hash = b.getAttribute('data-ag-pd-commit-hash') || '';
        if (!hash) return;
        pState.pdExpandedCommitHash = pState.pdExpandedCommitHash === hash ? '' : hash;
        pHooks.renderProjectsView?.();
        const activeDir = (project.dirPath && pState.pdActiveWorktreeByProj?.[project.dirPath]) || project.dirPath;
        if (pState.pdExpandedCommitHash && activeDir) {
          fetchCommitDetail(activeDir, hash);
        }
      });
    });

    el.querySelectorAll('[data-ag-pd-copy-hash]').forEach((b) => {
      b.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const hash = b.getAttribute('data-ag-pd-copy-hash') || '';
        if (!hash) return;
        try {
          await navigator.clipboard?.writeText?.(hash);
          pHooks.showProjectsFloatingNotice?.(L(`已复制 Hash: ${hash}`, `Copied hash: ${hash}`));
        } catch {
          pHooks.showProjectsFloatingNotice?.(hash);
        }
      });
    });

    el.querySelectorAll('[data-ag-pd-reveal-rel]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const rel = b.getAttribute('data-ag-pd-reveal-rel') || '';
        const activeDir = (project.dirPath && pState.pdActiveWorktreeByProj?.[project.dirPath]) || project.dirPath;
        if (!rel || !activeDir || !desktopRpc.isAvailable()) return;
        const targetPath = `${String(activeDir).replace(/[\\/]+$/, '')}/${rel.replace(/^\/+/, '')}`;
        desktopRpc.host.file.reveal({ dirPath: project.dirPath, targetPath }, { timeoutMs: 5000 });
      });
    });

    el.querySelectorAll('[data-ag-pd-mention-rel]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const rel = b.getAttribute('data-ag-pd-mention-rel') || '';
        const compInput = el.querySelector('#ag-pd-composer-input');
        const activeDir = (project.dirPath && pState.pdActiveWorktreeByProj?.[project.dirPath]) || project.dirPath;
        const item = buildFileMentionItem({ ...project, dirPath: activeDir }, rel);
        if (item && compInput) {
          pHooks.appendDroppedMentionsToPdComposer?.(project, compInput, [item]);
        }
      });
    });

    pHooks.bindCockpitWorktreeEvents?.({
      el,
      project,
      onRefreshStatus: (wtPath, force) => fetchProjectWorkspaceStatus(project.dirPath, { worktreePath: wtPath, force }),
    });

    const crumbToggle = el.querySelector('[data-ag-pd-crumb-toggle]');
    if (crumbToggle) {
      crumbToggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pState.pdBreadcrumbMenuOpen = !pState.pdBreadcrumbMenuOpen;
        pHooks.renderProjectsView?.();
      });
    }

    el.querySelectorAll('[data-ag-pd-crumb-select]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const nextId = b.getAttribute('data-ag-pd-crumb-select') || '';
        pState.pdBreadcrumbMenuOpen = false;
        if (nextId && nextId !== project.id) {
          onSwitchProject?.(nextId);
        } else {
          pHooks.renderProjectsView?.();
        }
      });
    });

    const chatSearchInput = el.querySelector('#ag-pd-chat-search');
    if (chatSearchInput) {
      if (hadChatSearchFocus) {
        chatSearchInput.focus();
        if (typeof chatSelStart === 'number') {
          try {
            chatSearchInput.setSelectionRange(chatSelStart, chatSelStart);
          } catch {}
        }
      }
      chatSearchInput.addEventListener('input', () => {
        pState.projectChatSearchQuery = chatSearchInput.value || '';
        pHooks.renderProjectsView?.();
      });
    }
  }

  function cleanInlineMarkdown(raw) {
    return String(raw || '')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '• ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function formatInstructionsPreview(rawMarkdown) {
    const raw = String(rawMarkdown || '').trim();
    if (!raw) return { node: null, lineCount: 0 };
    const rawLines = raw.split(/\r?\n/);
    let heading = '';
    const lines = [];
    let inFence = false;
    let nonEmptyCount = 0;

    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^```/.test(trimmed)) {
        inFence = !inFence;
        continue;
      }
      nonEmptyCount += 1;
      if (inFence || /^[-*_]{3,}$/.test(trimmed)) continue;

      const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
      if (headingMatch) {
        const cleanHead = cleanInlineMarkdown(headingMatch[1]);
        if (!heading && cleanHead) heading = cleanHead;
        else if (cleanHead && lines.length < 3) lines.push(cleanHead);
        continue;
      }

      const strippedQuote = trimmed.replace(/^>+\s*/, '');
      const cleanLine = cleanInlineMarkdown(strippedQuote);
      if (cleanLine && lines.length < 3) lines.push(cleanLine);
    }

    return {
      lineCount: nonEmptyCount,
      node: h(
        'div',
        { className: 'ag-pd-inst-rich' },
        heading && h('div', { className: 'ag-pd-inst-title' }, heading),
        lines.length > 0 && h('div', { className: 'ag-pd-inst-lines' }, lines.map((ln) => h('div', { className: 'ag-pd-inst-line' }, ln)))
      ),
    };
  }

  function buildTopbar({ project, allProjects }) {
    const list = Array.isArray(allProjects) ? allProjects : [];
    const curCrumb = list.length > 1
      ? h(
          'div',
          { className: 'ag-pd-crumb-wrap' },
          h(
            'button',
            { type: 'button', className: 'ag-pd-crumb-switch', 'data-ag-pd-crumb-toggle': 'true', 'aria-haspopup': 'menu', 'aria-expanded': pState.pdBreadcrumbMenuOpen ? 'true' : 'false', title: L('切换项目', 'Switch project') },
            h('span', { className: 'ag-pd-crumb-cur' }, project.name),
            renderIcon(SVG_PROJ_CHEVRON)
          ),
          pState.pdBreadcrumbMenuOpen &&
            h(
              'div',
              { className: 'ag-pd-crumb-menu', role: 'menu' },
              list.map((p) => {
                const isCur = p.id === project.id;
                return h(
                  'button',
                  { type: 'button', className: 'ag-pd-crumb-opt', role: 'menuitem', 'data-active': isCur ? 'true' : 'false', 'data-ag-pd-crumb-select': p.id },
                  h('span', { className: 'ag-pd-crumb-opt-name' }, p.name),
                  h('span', { className: 'ag-pd-crumb-opt-meta' }, String(p.chatCount || 0)),
                  isCur && h('span', { className: 'ag-pd-crumb-check', 'aria-hidden': 'true' }, '✓')
                );
              })
            )
        )
      : h('span', { className: 'ag-pd-crumb-cur' }, project.name);

    return h(
      'div',
      { className: 'ag-pd-topbar' },
      h(
        'nav',
        { className: 'ag-pd-breadcrumb', 'aria-label': 'Breadcrumb' },
        h('button', { type: 'button', className: 'ag-pd-crumb-root', 'data-ag-pd-back': 'true' }, L('项目', 'Projects')),
        h('span', { className: 'ag-pd-crumb-sep' }, '/'),
        curCrumb
      ),
      !project.isBuiltin &&
        h(
          'div',
          { className: 'ag-pd-topbar-right' },
          h('button', { type: 'button', className: 'ag-pd-more-btn', 'data-ag-pd-proj-menu': 'true', 'aria-label': L('项目操作', 'Project options'), title: L('更多操作', 'More options') }, renderIcon(RECENT_MORE_SVG))
        )
    );
  }

  function buildGitMetaTag(git, remoteUrl) {
    if (!git || !git.branch) return null;
    const dirty = Number(git.changedFiles || 0);
    const stateLabel = dirty > 0 ? L(`${dirty} 个修改`, `${dirty} modified`) : 'clean';
    const diffTip = dirty > 0 ? ` (+${Number(git.added || 0)} / -${Number(git.deleted || 0)})` : '';
    const inner = [renderIcon(SVG_PROJ_GIT_BRANCH), h('span', null, git.branch), h('span', { className: 'ag-pd-meta-dot', 'aria-hidden': 'true' }), h('span', { className: 'ag-pd-meta-state' }, stateLabel)];
    if (dirty > 0) {
      return h('button', { type: 'button', className: 'ag-pd-meta-chip ag-pd-meta-git', 'data-dirty': 'true', 'data-ag-pd-toggle-dirty': 'true', title: `${git.branch} · ${stateLabel}${diffTip} — ${L('点击展开改动清单', 'Click to view dirty files')}` }, inner);
    }
    if (remoteUrl) {
      return h('button', { type: 'button', className: 'ag-pd-meta-chip ag-pd-meta-git', 'data-dirty': 'false', 'data-ag-pd-open-remote': remoteUrl, title: `${git.branch} · clean — ${L('点击打开远程仓库', 'Click to open remote repo')}` }, inner);
    }
    return h('span', { className: 'ag-pd-meta-chip ag-pd-meta-git', 'data-dirty': 'false', title: `${git.branch} · ${stateLabel}` }, inner);
  }

  function buildProjectHero({ project, wsStatus, hasLocalDir, shortPath }) {
    const data = wsStatus && wsStatus.ok ? wsStatus : null;
    const rawVer = data?.latestTag || (data?.pkgVersion ? `v${data.pkgVersion}` : '');
    const chatCount = Array.isArray(project?.chats) ? project.chats.length : 0;
    const remoteUrl = project?.remoteUrl || data?.remoteUrl || '';
    const remoteLabel = project?.remoteLabel || data?.remoteLabel || remoteUrl;

    const metaChips = [];
    if (hasLocalDir && shortPath) {
      metaChips.push(
        h('button', { type: 'button', className: 'ag-pd-meta-chip ag-pd-meta-path', 'data-ag-pd-open-finder': 'true', title: L(`点击在${FILE_MANAGER_ZH}中打开 · 右键复制路径：`, `Click to open in ${FILE_MANAGER_EN} · Right-click to copy: `) + project.dirPath }, renderIcon(SVG_CLAUDE_PROJECTS_ICON), h('span', null, shortPath))
      );
    } else if (remoteUrl) {
      metaChips.push(
        h('button', { type: 'button', className: 'ag-pd-meta-chip ag-pd-meta-path ag-pd-meta-remote', 'data-ag-pd-open-remote': remoteUrl, title: L('点击在浏览器打开 Git 仓库 · 右键复制链接：', 'Click to open Git repository · Right-click to copy: ') + remoteUrl }, renderIcon(SVG_PROJ_EXTERNAL), h('span', null, remoteLabel))
      );
    }
    if (data?.git) metaChips.push(buildGitMetaTag(data.git, remoteUrl));
    metaChips.push(
      h('span', { className: 'ag-pd-meta-chip' }, L(`${chatCount} 场对话`, `${chatCount} ${chatCount === 1 ? 'chat' : 'chats'}`)),
      h('span', { id: 'agy-pd-hero-usage', 'data-maga-own': '1', className: 'ag-pd-meta-chip ag-pd-meta-usage', hidden: true })
    );

    return h(
      'div',
      { className: 'ag-pd-title-row ag-pd-hero' },
      h(
        'div',
        { className: 'ag-pd-hero-main' },
        h('div', { className: 'ag-pd-hero-title-wrap' }, h('h1', { className: 'ag-pd-title' }, project.name), rawVer && h('span', { className: 'ag-pd-ver-badge' }, rawVer)),
        h('div', { className: 'ag-pd-meta-strip' }, metaChips)
      )
    );
  }

  function buildCommitDetail({ project, commit, remoteUrl, activeDir }) {
    if (pState.pdExpandedCommitHash !== commit.hash) return null;
    const detailDir = activeDir || (project.dirPath && pState.pdActiveWorktreeByProj?.[project.dirPath]) || project.dirPath;
    const cacheKey = `${detailDir}:${commit.hash}`;
    const detail = pState.pdCommitDetailMap[cacheKey] || null;
    const isLoading = pState.pdCommitBusyKey === cacheKey;

    if (!detail) {
      return h('div', { className: 'ag-pd-commit-detail' }, h('div', { className: 'ag-pd-card-muted' }, isLoading ? L('正在加载提交详情…', 'Loading commit details…') : L('准备读取提交详情…', 'Reading commit metadata…')));
    }
    if (!detail.ok) {
      return h('div', { className: 'ag-pd-commit-detail' }, h('div', { className: 'ag-pd-card-muted' }, L('无法读取该提交明细。', 'Commit details unavailable.')));
    }

    const shownFiles = (Array.isArray(detail.files) ? detail.files : []).slice(0, 7);
    const askPrompt = L(
      `请使用 \`git show ${commit.hash}\` 检查这次提交（"${commit.subject}"）的全部代码改动，梳理影响范围并指出潜在风险。`,
      `Inspect commit \`${commit.hash}\` ("${commit.subject}") via \`git show ${commit.hash}\`, summarize the changes, and flag any risks.`
    );
    const fullHash = detail.fullHash || commit.fullHash || commit.hash;
    let remoteCommitUrl = '';
    if (remoteUrl) {
      let host = '';
      try { host = new URL(remoteUrl).hostname.toLowerCase(); } catch {}
      remoteCommitUrl = host.includes('gitlab') ? `${remoteUrl}/-/commit/${fullHash}` : host.includes('bitbucket') ? `${remoteUrl}/commits/${fullHash}` : `${remoteUrl}/commit/${fullHash}`;
    }

    return h(
      'div',
      { className: 'ag-pd-commit-detail', 'data-ag-pd-commit-detail': commit.hash },
      h('div', { className: 'ag-pd-commit-meta' }, [detail.author, detail.date, detail.totalFiles ? L(`${detail.totalFiles} 个文件`, `${detail.totalFiles} files`) : ''].filter(Boolean).join(' · ')),
      detail.body && h('div', { className: 'ag-pd-commit-body' }, detail.body),
      shownFiles.length > 0 &&
        h(
          'div',
          { className: 'ag-pd-commit-files' },
          shownFiles.map((f) =>
            h('button', { type: 'button', className: 'ag-pd-commit-file-btn', 'data-ag-pd-reveal-rel': f.path, title: `${f.path} (+${f.added}/-${f.deleted})` }, h('span', { className: 'ag-pd-dirty-path-txt' }, f.path), h('span', { className: 'ag-pd-dirty-stat' }, `+${f.added} -${f.deleted}`))
          ),
          detail.totalFiles > shownFiles.length && h('div', { className: 'ag-pd-commit-more' }, L(`还有 ${detail.totalFiles - shownFiles.length} 个改动文件`, `+${detail.totalFiles - shownFiles.length} more files`))
        ),
      h(
        'div',
        { className: 'ag-pd-git-actions' },
        h('button', { type: 'button', className: 'ag-pd-git-act-btn is-primary', 'data-ag-pd-starter-prompt': askPrompt }, L('让 Agent 分析', 'Ask Agent')),
        h('button', { type: 'button', className: 'ag-pd-git-act-btn', 'data-ag-pd-copy-hash': commit.hash }, L('复制 Hash', 'Copy hash')),
        remoteCommitUrl && h('button', { type: 'button', className: 'ag-pd-git-act-btn', 'data-ag-pd-open-remote': remoteCommitUrl }, L('Git 链接 ↗', 'Remote ↗'))
      )
    );
  }

  function buildWorkspacePulseSection({ project, hasLocalDir, wsStatus, isLoading }) {
    const data = wsStatus && wsStatus.ok ? wsStatus : null;
    const remoteUrl = project?.remoteUrl || data?.remoteUrl || '';
    const remoteLabel = project?.remoteLabel || data?.remoteLabel || remoteUrl;

    if (!hasLocalDir) {
      if (!remoteUrl) return null;
      return h(
        'div',
        { className: 'ag-pd-section ag-pd-repo-sec', 'data-ag-pd-repo-sec': 'true' },
        h('div', { className: 'ag-pd-sec-hdr' }, h('span', { className: 'ag-pd-sec-title' }, L('代码仓库', 'Repository')), h('button', { type: 'button', className: 'ag-pd-repo-ext-btn', 'data-ag-pd-open-remote': remoteUrl, title: remoteUrl }, renderIcon(SVG_PROJ_EXTERNAL))),
        h('button', { type: 'button', className: 'ag-pd-remote-link-row', 'data-ag-pd-open-remote': remoteUrl }, renderIcon(SVG_PROJ_GIT_BRANCH), h('span', null, remoteLabel), h('span', { className: 'ag-pd-remote-arrow' }, '↗'))
      );
    }

    const git = data?.git || null;
    const commits = Array.isArray(data?.recentCommits) ? data.recentCommits.slice(0, 3) : [];
    const dirtyFiles = Array.isArray(data?.dirtyFiles) ? data.dirtyFiles : [];
    const dirtyCount = Number(git?.changedFiles || 0);
    const wtStripNode = pHooks.buildCockpitWorktreeStrip?.({ project, wsStatus }) || null;
    const hasWtStrip = Boolean(wtStripNode);
    const policyBarNode = !hasWtStrip && git ? pHooks.buildCockpitPolicyBar?.({ project, wsStatus }) || null : null;

    const extBtn = remoteUrl
      ? h('button', { type: 'button', className: 'ag-pd-repo-ext-btn', 'data-ag-pd-open-remote': remoteUrl, title: L('在浏览器打开远程仓库：', 'Open remote repo: ') + remoteLabel, 'aria-label': L('打开远程仓库', 'Open remote repo') }, renderIcon(SVG_PROJ_EXTERNAL))
      : null;

    const added = Number(git?.added || 0);
    const deleted = Number(git?.deleted || 0);
    const diffStat = added > 0 || deleted > 0
      ? h('span', { className: 'ag-pd-repo-diff' }, added > 0 && h('span', { className: 'ag-pd-diff-add' }, `+${added}`), deleted > 0 && h('span', { className: 'ag-pd-diff-del' }, `-${deleted}`))
      : null;

    const dirtyPill = dirtyCount > 0
      ? h('button', { type: 'button', className: 'ag-pd-repo-status ag-pd-repo-dirty ag-pd-repo-dirty-btn', 'data-ag-pd-toggle-dirty': 'true', 'aria-expanded': pState.pdDirtyExpanded ? 'true' : 'false', title: L('点击展开或收起未提交文件', 'Click to inspect uncommitted files') }, h('span', { className: 'ag-pd-repo-dirty-cnt' }, L(`${dirtyCount} 修改`, `${dirtyCount} mod`)), diffStat, iconRepoChev())
      : h('span', { className: 'ag-pd-repo-status ag-pd-repo-clean' }, h('span', { className: 'ag-pd-repo-clean-dot', 'aria-hidden': 'true' }), h('span', null, L('干净', 'Clean')));

    const rightPills = git
      ? h('div', { className: 'ag-pd-repo-pills' }, !hasWtStrip && git?.branch && h('span', { className: 'ag-pd-repo-branch', title: git.branch }, git.branch), dirtyPill, extBtn)
      : isLoading
        ? h('div', { className: 'ag-pd-repo-pills' }, h('span', { className: 'ag-pd-repo-status ag-pd-repo-loading' }, L('读取中…', 'Loading…')), extBtn)
        : extBtn
          ? h('div', { className: 'ag-pd-repo-pills' }, extBtn)
          : null;

    let dirtyDrawer = null;
    if (pState.pdDirtyExpanded && dirtyFiles.length > 0) {
      const reviewPrompt = L(`请检查当前工作区全部 ${dirtyCount} 个未提交改动（\`git status\` / \`git diff\`），总结关键变更并排查潜在风险。`, `Inspect all ${dirtyCount} uncommitted changes (\`git status\` / \`git diff\`), summarize the diff, and check for bugs or risks.`);
      const commitPrompt = L('请查看当前 `git diff`，为这批未提交改动拟定一条清晰规范的 Conventional Commit 提交信息（先不要自动提交）。', 'Review current `git diff` and draft a concise Conventional Commit message for these changes (do not commit yet).');
      dirtyDrawer = h(
        'div',
        { className: 'ag-pd-dirty-drawer', 'data-ag-pd-dirty-drawer': 'true' },
        h(
          'div',
          { className: 'ag-pd-dirty-list' },
          dirtyFiles.map((f) => {
            const statTxt = f.added || f.deleted ? `+${f.added} -${f.deleted}` : '';
            return h(
              'div',
              { className: 'ag-pd-dirty-row' },
              h('span', { className: 'ag-pd-dirty-st', 'data-st': f.status }, f.status),
              h('button', { type: 'button', className: 'ag-pd-dirty-path', 'data-ag-pd-reveal-rel': f.path, title: L(`在${FILE_MANAGER_ZH}中定位：`, `Reveal in ${FILE_MANAGER_EN}: `) + f.path }, f.path),
              statTxt && h('span', { className: 'ag-pd-dirty-stat' }, statTxt),
              h('button', { type: 'button', className: 'ag-pd-dirty-mention-btn', 'data-ag-pd-mention-rel': f.path, title: L('引用 @文件 到输入框', 'Mention @file in composer'), 'aria-label': L('引用文件', 'Mention file') }, '+')
            );
          })
        ),
        h(
          'div',
          { className: 'ag-pd-git-actions' },
          h('button', { type: 'button', className: 'ag-pd-git-act-btn is-primary', 'data-ag-pd-starter-prompt': reviewPrompt }, L('审查全部改动', 'Review changes')),
          h('button', { type: 'button', className: 'ag-pd-git-act-btn', 'data-ag-pd-starter-prompt': commitPrompt }, L('生成 Commit', 'Draft commit'))
        )
      );
    }

    const bodyNode = commits.length
      ? h(
          'div',
          { className: 'ag-pd-commit-list' },
          commits.map((c) => {
            const isExp = pState.pdExpandedCommitHash === c.hash;
            return h(
              'div',
              { className: 'ag-pd-commit-item', 'data-expanded': isExp ? 'true' : 'false' },
              h(
                'button',
                { type: 'button', className: 'ag-pd-commit-row', 'data-ag-pd-commit-hash': c.hash, 'data-expanded': isExp ? 'true' : 'false', title: `${c.hash} ${c.subject} — ${L('点击展开详情', 'Click for details')}` },
                h('span', { className: 'ag-pd-commit-hash' }, c.hash),
                h('span', { className: 'ag-pd-commit-subj' }, c.subject),
                h('span', { className: 'ag-pd-commit-time' }, c.relTime)
              ),
              buildCommitDetail({ project, commit: c, remoteUrl, activeDir: data?.activeWorktreePath || project.dirPath })
            );
          })
        )
      : h('div', { className: 'ag-pd-card-muted' }, isLoading && !data ? L('正在读取本地 Git 状态与最近提交…', 'Reading Git branch & recent commits…') : !git ? L('当前目录未初始化 Git 仓库或暂无提交记录。', 'No Git repository or commits detected.') : L('当前分支工作区干净，暂无最近提交列表。', 'Clean working tree.'));

    return h(
      'div',
      { className: 'ag-pd-section ag-pd-repo-sec', 'data-ag-pd-repo-sec': 'true' },
      h('div', { className: 'ag-pd-sec-hdr' }, h('span', { className: 'ag-pd-sec-title' }, L('代码仓库', 'Repository')), rightPills),
      wtStripNode,
      policyBarNode,
      dirtyDrawer,
      bodyNode
    );
  }

  function buildQuickActionsStrip({ project, hasLocalDir, wsStatus, instructions, aiSuggestionsState = null, isLoadingAi = false, isLoadingLearn = false }) {
    if (!project || !Array.isArray(project.chats) || project.chats.length === 0) return null;
    const data = wsStatus && wsStatus.ok ? wsStatus : null;
    const git = data?.git || null;
    const scripts = Array.isArray(data?.scripts) ? data.scripts : [];
    const aiList = Array.isArray(aiSuggestionsState?.suggestions) ? aiSuggestionsState.suggestions.slice(0, 3) : [];
    const showRefreshBtn = Boolean(hasLocalDir && aiSuggestionsState?.hasApiKey && aiSuggestionsState?.enabled);
    const tailNode = h(
      'div',
      { className: 'ag-pd-quick-tail' },
      h(
        'button',
        {
          type: 'button',
          className: `ag-pd-quick-pill ag-pd-learn-btn${isLoadingLearn ? ' is-busy' : ''}`,
          'data-ag-pd-learn-pack': 'true',
          disabled: isLoadingLearn,
          title: L('跨会话扫描近期踩坑命令与中途纠偏，拉起审阅式经验提炼（按住 Shift 点击重扫最近 14 天全量）', 'Scan recent chats for command pivots & mid-chat corrections to launch a review-first distillation (Shift+Click to rescan full 14d)'),
        },
        isLoadingLearn ? L('提炼中…', 'Scanning…') : L('经验提炼', 'Distill')
      ),
      showRefreshBtn &&
        h('button', { type: 'button', className: `ag-pd-quick-refresh${isLoadingAi ? ' is-busy' : ''}`, 'data-ag-pd-sugg-refresh': 'true', title: L('基于最近对话刷新 AI 建议', 'Refresh AI suggestions from recent chats'), 'aria-label': L('刷新建议', 'Refresh suggestions') }, renderIcon(SVG_PROJ_REFRESH))
    );

    if (aiList.length > 0) {
      return h(
        'div',
        { className: 'ag-pd-quick-strip', 'data-ag-pd-quick-strip': 'true', 'data-mode': 'ai', 'data-count': String(aiList.length) },
        h(
          'div',
          { className: 'ag-pd-quick-pills' },
          aiList.map((s, idx) => {
            const branchName = typeof s.branch === 'string' ? s.branch.trim() : '';
            const showBranch = Boolean(branchName && branchName !== 'main' && branchName !== 'master');
            const tip = [showBranch ? `${s.label} (${branchName})` : s.label, s.reason, L('点击填入输入框 · 按住 Shift 直接发送', 'Click to fill · Shift+Click to send')].filter(Boolean).join('\n');
            return h(
              'button',
              { type: 'button', className: 'ag-pd-quick-pill is-ai', 'data-ag-pd-ai-sugg-idx': String(idx), title: tip },
              h('span', { className: 'ag-pd-quick-pill-spark', 'aria-hidden': 'true' }, iconAiSparkle()),
              h('span', { className: 'ag-pd-quick-pill-label' }, s.label),
              showBranch && h('span', { className: 'ag-pd-quick-pill-branch', title: branchName }, branchName)
            );
          })
        ),
        tailNode
      );
    }

    const actions = [];
    if (git && git.changedFiles > 0) {
      actions.push({
        label: L(`审查改动 (${git.changedFiles})`, `Review changes (${git.changedFiles})`),
        prompt: L(`请先检查当前工作区 ${git.changedFiles} 个未提交改动（\`git status\` / \`git diff\`），总结变更并排查隐患。`, `Inspect the ${git.changedFiles} uncommitted changes (\`git status\` / \`git diff\`), summarize the delta, and check for risks.`),
      });
    }
    if (scripts.includes('test')) {
      actions.push({
        label: L('运行测试', 'Run tests'),
        prompt: L('请运行项目测试（`npm test`）并汇报通过情况与耗时；若有失败请定位原因。', 'Run the project test suite (`npm test`), report results, and diagnose any failures.'),
      });
    }
    if (hasLocalDir && data?.recentCommits?.length) {
      actions.push({
        label: L('梳理最近提交', 'Summarize commits'),
        prompt: L('请梳理最近几次 Git 提交的改动主线、当前阶段重点及下一步建议。', 'Summarize the recent Git commits, current project status, and suggested next steps.'),
      });
    }

    return h(
      'div',
      { className: 'ag-pd-quick-strip', 'data-ag-pd-quick-strip': 'true', 'data-mode': 'static' },
      h(
        'div',
        { className: 'ag-pd-quick-pills' },
        actions.slice(0, 4).map((a) =>
          h('button', { type: 'button', className: 'ag-pd-quick-pill', 'data-ag-pd-starter-prompt': a.prompt, title: L('点击填入输入框 · 按住 Shift 直接发送', 'Click to fill · Shift+Click to send') }, a.label)
        )
      ),
      tailNode
    );
  }

  function buildQuickStarters({ project, hasLocalDir, wsStatus, instructions, filesCount }) {
    if (!project || (Array.isArray(project.chats) && project.chats.length > 0)) return null;
    const data = wsStatus && wsStatus.ok ? wsStatus : null;
    const git = data?.git || null;
    const scripts = Array.isArray(data?.scripts) ? data.scripts : [];

    const pills = [];
    if (instructions) pills.push(h('span', { className: 'ag-pd-ready-pill is-ok' }, 'AGENTS.md ✓'));
    if (git?.branch) {
      const dirty = Number(git.changedFiles || 0);
      pills.push(h('span', { className: `ag-pd-ready-pill${dirty > 0 ? ' is-warn' : ''}` }, `Git: ${git.branch}${dirty > 0 ? ` · ${L(`${dirty} 项未提交`, `${dirty} dirty`)}` : ''}`));
    }
    if (filesCount > 0) pills.push(h('span', { className: 'ag-pd-ready-pill' }, L(`已附加 ${filesCount} 个文件`, `${filesCount} context files`)));

    const starters = [];
    if (git && git.changedFiles > 0) {
      starters.push({ label: L('审查未提交改动', 'Review uncommitted changes'), sub: L(`检查当前 ${git.changedFiles} 个修改文件并给出改进建议`, `Inspect ${git.changedFiles} modified files for bugs or risks`), prompt: L('请先检查当前工作区所有未提交改动（`git status` / `git diff`），总结变更内容并指出潜在风险或可优化点。', 'Inspect all uncommitted changes (`git status` / `git diff`), summarize the delta, and highlight any bugs or risks.') });
    } else if (hasLocalDir) {
      starters.push({ label: L('梳理最近提交与架构', 'Summarize repo & recent commits'), sub: L('快速建立项目上下文，准备下一轮开发', 'Catch up on recent commits and core module layout'), prompt: L('请结合项目 `AGENTS.md` 与最近几次提交记录，快速梳理当前项目的核心架构与待办脉络。', 'Review `AGENTS.md` and recent commits to summarize the current project architecture and active focus.') });
    } else {
      starters.push({ label: L('明确任务目标与范围', 'Define task scope'), sub: L('描述需求与预期产出，开启项目第一场对话', 'Outline requirements and deliverables to get started'), prompt: L('帮我梳理并规划这个任务的目标、边界与实施步骤：', 'Help me scope and plan this task step by step: ') });
    }
    if (scripts.includes('test')) {
      starters.push({ label: L('运行测试并排查问题', 'Run test suite & check health'), sub: L('执行 `npm test` 验证当前代码库稳定性', 'Execute `npm test` and inspect any warnings or failures'), prompt: L('请运行本项目的测试套件（`npm test`）并汇报通过情况；如有失败项请定位根因。', 'Run the project test suite (`npm test`), report results, and diagnose any failures.') });
    } else {
      starters.push({ label: L('诊断与性能优化排查', 'Audit performance & bottlenecks'), sub: L('定位潜在冗余逻辑、边界异常或性能瓶颈', 'Check hot paths, state management, and error handling'), prompt: L('请从性能、冗余代码与边界异常处理三个维度检查本项目关键路径并给出重构建议。', 'Audit this codebase for performance bottlenecks, redundant logic, and missing edge-case handling.') });
    }
    starters.push(
      { label: L('深度规划下一步 (/plan)', 'Plan next milestone (/plan)'), sub: L('拆解实现方案与验收标准后再动手编码', 'Design architecture & verification plan before editing'), prompt: `/plan ${L('请针对我接下来要做的需求先输出结构化方案与验证清单：', 'Design a concise plan and verification checklist for: ')}` },
      { label: L('完善项目指令 (AGENTS.md)', 'Refine AGENTS.md rules'), sub: L('检查仓库结构与常用命令，更新协作规范', 'Keep build commands, invariants, and conventions sharp'), prompt: L('请检查当前项目结构与 `package.json` 脚本，帮我审阅并补充更精炼实用的 `AGENTS.md` 协作规范。', 'Inspect the repository layout and scripts, then suggest refinements to keep `AGENTS.md` concise and accurate.') }
    );

    return h(
      'div',
      { className: 'ag-pd-ready-card', 'data-ag-pd-ready': 'true' },
      h('div', { className: 'ag-pd-ready-hdr' }, h('div', { className: 'ag-pd-ready-title' }, L('工作台已就绪 · 选个起点快速开聊', 'Workspace ready · Pick a starting point')), pills.length > 0 && h('div', { className: 'ag-pd-ready-pills' }, pills)),
      h(
        'div',
        { className: 'ag-pd-starter-grid' },
        starters.map((s) =>
          h('button', { type: 'button', className: 'ag-pd-starter-btn', 'data-ag-pd-starter-prompt': s.prompt }, h('span', { className: 'ag-pd-starter-label' }, s.label), h('span', { className: 'ag-pd-starter-sub' }, s.sub))
        )
      )
    );
  }

  function buildRecentsHeader({ totalCount, query }) {
    return h(
      'div',
      { className: 'ag-pd-recents-hdr' },
      h('div', { className: 'ag-pd-recents-title-wrap' }, h('span', null, L('最近对话', 'Recents')), totalCount > 0 && h('span', { className: 'ag-pd-recents-count' }, String(totalCount))),
      totalCount >= 4 &&
        h('label', { className: 'ag-pd-chat-search' }, renderIcon(SVG_PROJ_SEARCH_ICON), h('input', { id: 'ag-pd-chat-search', type: 'search', value: query || '', placeholder: L('筛选历史对话…', 'Filter conversations…') }))
    );
  }

  function buildProjectsGridView({ allProjects, FEAT, RECENT_MORE_SVG: moreIcon, formatProjectTimeAgo }) {
    const q = pState.projectsSearchQuery.trim().toLowerCase();
    const filtered = allProjects
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.shortPath.toLowerCase().includes(q) || (p.remoteLabel || '').toLowerCase().includes(q))
      .sort((a, b) => {
        if (pState.projectsSortMode === 'name') return a.name.localeCompare(b.name, 'zh-Hans-CN');
        if (pState.projectsSortMode === 'usage') {
          const uA = Number(pState.projectsUsageMap?.[a.id]?.totalTokens || 0);
          const uB = Number(pState.projectsUsageMap?.[b.id]?.totalTokens || 0);
          if (uB !== uA) return uB - uA;
        }
        const ctxA = a.dirPath ? pState.projectsContextMap[a.dirPath] : null;
        const ctxB = b.dirPath ? pState.projectsContextMap[b.dirPath] : null;
        const tA = Math.max(a.lastSec * 1000, Number(pState.projectsNativeMtimeMap[a.id] || 0), ctxA ? Number(ctxA.lastModifiedMs || 0) : 0);
        const tB = Math.max(b.lastSec * 1000, Number(pState.projectsNativeMtimeMap[b.id] || 0), ctxB ? Number(ctxB.lastModifiedMs || 0) : 0);
        return tB - tA || a.name.localeCompare(b.name, 'zh-Hans-CN');
      });

    let totalPending = 0;
    let totalRunning = 0;
    let totalChats = 0;
    const allRunningItems = [];
    for (const p of filtered) {
      totalPending += Number(p.waitingCount || 0);
      totalRunning += Number(p.runningCount || 0);
      totalChats += Number(p.chatCount || 0);
      if (Array.isArray(p.runningChats)) allRunningItems.push(...p.runningChats);
    }

    const cardNodes = filtered.length
      ? filtered.map((p) => {
          const ctx = p.dirPath ? pState.projectsContextMap[p.dirPath] : null;
          const nativeProjMs = Number(pState.projectsNativeMtimeMap[p.id] || 0);
          const ctxActivityMs = ctx ? Math.max(Number(ctx.lastModifiedMs || 0), Number(ctx.dirMtimeMs || 0)) : 0;
          const effectiveSec = p.lastSec || Math.floor(Math.max(nativeProjMs, ctxActivityMs) / 1000);
          const metaText = `${effectiveSec ? formatProjectTimeAgo(effectiveSec) : L('刚刚', 'now')} · ${FEAT.i18n ? `${p.chatCount} 个对话` : `${p.chatCount} ${p.chatCount === 1 ? 'chat' : 'chats'}`}`;
          const tagLabel = (ctx && ctx.gitBranch) || (p.isRemote ? p.remoteLabel : '');
          const hasInstructions = Boolean(ctx && typeof ctx.instructions === 'string' && ctx.instructions.trim());
          const wtList = p.dirPath ? pState.repoWorktreesMap?.[p.dirPath]?.data?.worktrees : null;
          const wtCount = Array.isArray(wtList) ? wtList.length : 0;
          const subtags = [
            tagLabel && h('span', { className: 'ag-proj-card-tag' }, tagLabel),
            hasInstructions && h('span', { className: 'ag-proj-card-chip' }, 'AGENTS'),
            wtCount > 1 && h('span', { className: 'ag-proj-card-chip', title: L(`${wtCount} 个并行 Worktree`, `${wtCount} worktrees`) }, `⎇ ${wtCount}`),
          ].filter(Boolean);

          const statusKind = p.statusKind || (p.waitingCount > 0 ? 'pending' : p.runningCount > 0 ? 'running' : p.unreadCount > 0 ? 'unread' : p.chatCount === 0 ? 'empty' : 'idle');
          const cardRunSubkind = statusKind === 'running' ? p.runningSubkind || 'orbit' : '';
          let statusPill = null;
          if (statusKind === 'pending') {
            statusPill = h('span', { className: 'ag-proj-card-status', 'data-kind': 'pending' }, h('span', { className: 'ag-proj-status-dot', 'aria-hidden': 'true' }), h('span', null, L(`${p.waitingCount || 1} 待确认`, `${p.waitingCount || 1} pending`)));
          } else if (statusKind === 'running') {
            const runLbl = formatRunningPillText ? formatRunningPillText(cardRunSubkind, p.runningCount || 1, Boolean(p.runningMixed), L) : L(`${p.runningCount || 1} 运行中`, `${p.runningCount || 1} running`);
            const runTip = formatRunningBreakdownTooltip ? formatRunningBreakdownTooltip(p.runningChats, L) : '';
            statusPill = h('span', { className: 'ag-proj-card-status', 'data-kind': 'running', 'data-subkind': cardRunSubkind, ...(runTip ? { title: runTip } : {}) }, renderRunningGlyphEl(cardRunSubkind), h('span', null, runLbl));
          } else if (statusKind === 'unread') {
            statusPill = h('span', { className: 'ag-proj-card-status', 'data-kind': 'unread' }, h('span', { className: 'ag-claude-unread-dot', 'aria-hidden': 'true' }), h('span', null, L('未读', 'Unread')));
          }

          const latestTitle = p.latestChat && p.latestChat.title ? String(p.latestChat.title).trim() : '';
          const latestNode = latestTitle
            ? h('div', { className: 'ag-proj-card-latest', title: latestTitle }, latestTitle)
            : p.shortPath
              ? h('div', { className: 'ag-proj-card-latest is-muted', title: p.shortPath }, p.shortPath)
              : h('div', { className: 'ag-proj-card-latest is-muted' }, p.remoteLabel || L('暂无对话，点击开始', 'No conversations yet'));

          const tone = pickProjectTone(p);
          const projChatIds = (Array.isArray(p.chats) ? p.chats : []).map((c) => c && c.id).filter(Boolean).join(',');
          const metaTitle = p.shortPath || p.remoteUrl || '';
          return h(
            'article',
            { className: 'ag-proj-card', 'data-ag-proj-id': p.id, 'data-ag-proj-chat-ids': projChatIds, 'data-status': statusKind, ...(cardRunSubkind ? { 'data-status-subkind': cardRunSubkind } : {}), 'data-empty': p.chatCount === 0 ? 'true' : 'false', 'data-tone': tone, 'data-usage-tier': 'none', tabindex: '0' },
            h(
              'div',
              { className: 'ag-proj-card-head' },
              h('div', { className: 'ag-proj-card-avatar', 'data-tone': tone, 'aria-hidden': 'true' }, p.isRemote ? renderIcon(SVG_PROJ_EXTERNAL) : extractProjectMonogram(p.name)),
              h('div', { className: 'ag-proj-card-title-col' }, h('div', { className: 'ag-proj-card-title' }, p.name), subtags.length > 0 && h('div', { className: 'ag-proj-card-subtags' }, subtags)),
              h(
                'div',
                { className: 'ag-proj-card-head-r' },
                statusPill,
                h('span', { className: 'ag-proj-card-usage', 'data-ag-proj-usage-badge': p.id, 'data-usage-tier': 'none', hidden: true }),
                !p.isBuiltin && h('button', { type: 'button', className: 'ag-proj-card-more', 'data-ag-proj-menu': p.id, 'aria-label': L('项目操作', 'Project options'), title: L('更多操作', 'More options') }, renderIcon(moreIcon || RECENT_MORE_SVG))
              )
            ),
            h('div', { className: 'ag-proj-card-latest-row' }, h('span', { className: 'ag-proj-card-latest-icon', 'aria-hidden': 'true' }, iconCardChatTiny()), latestNode),
            h('div', { className: 'ag-proj-card-foot' }, h('div', { className: 'ag-proj-card-meta-wrap' }, h('span', { className: 'ag-proj-card-meta', ...(metaTitle ? { title: metaTitle } : {}) }, metaText)), h('span', { className: 'ag-proj-card-share', 'data-ag-proj-usage-share': p.id, hidden: true })),
            h('div', { className: 'ag-proj-card-bar', 'aria-hidden': 'true' }, h('div', { className: 'ag-proj-card-bar-fill' }))
          );
        })
      : [h('div', { className: 'ag-proj-empty' }, q ? L(`没有匹配「${pState.projectsSearchQuery}」的项目`, `No projects matching "${pState.projectsSearchQuery}"`) : L('还没有本地项目文件夹，点击右上角「新建项目」添加一个吧。', 'No local project folders yet. Click "New project" to add one.'))];

    const sortLabel = pState.projectsSortMode === 'usage' ? L('按用量', 'Usage') : pState.projectsSortMode === 'name' ? L('按名称', 'Name') : L('最近活跃', 'Recent');
    const runTip = formatRunningBreakdownTooltip && allRunningItems.length ? formatRunningBreakdownTooltip(allRunningItems, L) : '';

    return h(
      'div',
      { className: 'ag-proj-shell' },
      h(
        'header',
        { className: 'ag-proj-header' },
        h(
          'div',
          { className: 'ag-proj-heading-wrap' },
          h('h1', { className: 'ag-proj-heading' }, L('项目', 'Projects')),
          h(
            'div',
            { className: 'ag-proj-summary' },
            h('span', { className: 'ag-proj-summary-stat' }, FEAT.i18n ? `${filtered.length} 个项目` : `${filtered.length} ${filtered.length === 1 ? 'project' : 'projects'}`),
            h('span', { className: 'ag-proj-summary-stat' }, FEAT.i18n ? `${totalChats} 个对话` : `${totalChats} ${totalChats === 1 ? 'chat' : 'chats'}`),
            totalPending > 0 && h('span', { className: 'ag-proj-summary-pill', 'data-kind': 'pending' }, L(`${totalPending} 待确认`, `${totalPending} pending`)),
            totalRunning > 0 && h('span', { className: 'ag-proj-summary-pill', 'data-kind': 'running', ...(runTip ? { title: runTip } : {}) }, L(`${totalRunning} 运行中`, `${totalRunning} running`)),
            h('span', { className: 'ag-proj-summary-usage', 'data-ag-proj-total-usage': '1', hidden: true })
          )
        ),
        h(
          'div',
          { className: 'ag-proj-header-controls' },
          h('label', { className: 'ag-proj-search-wrap' }, renderIcon(SVG_PROJ_SEARCH_ICON), h('input', { id: 'ag-proj-search-input', type: 'search', value: pState.projectsSearchQuery, placeholder: L('搜索项目…', 'Search projects…') })),
          h('button', { type: 'button', className: 'ag-proj-sort-btn', 'data-ag-proj-sort': 'true', title: L('切换排序方式', 'Toggle sort order') }, `⇅ ${sortLabel}`),
          h('button', { type: 'button', className: 'ag-proj-new-btn', 'data-ag-proj-new': 'true' }, L('新建项目', 'New project'))
        )
      ),
      h('div', { className: 'ag-proj-grid' }, cardNodes)
    );
  }

  function buildDetailChats({ project, hasLocalDir, wsStatus, instructions, filesCount, chatQueryRaw, formatProjectTimeAgo }) {
    const query = String(chatQueryRaw || '').trim().toLowerCase();
    const filteredChats = query ? project.chats.filter((c) => String(c.title || '').toLowerCase().includes(query)) : project.chats;

    if (filteredChats.length) {
      return filteredChats.map((c) => {
        const runSub = c.runningSubkind || 'orbit';
        const runTip = c.running ? (formatRunningStatusTooltip ? formatRunningStatusTooltip({ subkind: runSub, detail: c.runningDetail }, L) : L('运行中', 'Running')) : '';
        const statusDot = c.waiting
          ? h('span', { className: 'ag-pd-dot ag-pd-dot-wait', title: L('待确认', 'Waiting') })
          : c.running
            ? h('span', { className: 'ag-pd-chat-status', 'data-kind': 'running', 'data-subkind': runSub, title: runTip }, renderRunningGlyphEl(runSub))
            : null;
        const wtBranch = pHooks.getConversationBranchBadge?.(c.id) || '';
        return h(
          'div',
          { role: 'button', tabindex: '0', className: 'ag-pd-chat-row', draggable: 'true', 'data-ag-pd-chat': c.id, 'data-ag-pd-chat-title': c.title },
          h('div', { className: 'ag-pd-chat-main' }, h('span', { className: 'ag-pd-chat-title' }, statusDot, c.pinned && h('span', { className: 'ag-pd-chat-pin', title: L('已置顶', 'Pinned') }, renderIcon(RECENT_PIN_SVG)), c.title), wtBranch && h('span', { className: 'ag-pd-chat-branch' }, wtBranch)),
          h('span', { className: 'ag-pd-chat-meta-r' }, h('span', { className: 'ag-pd-chat-usage', 'data-ag-pd-chat-usage': c.id, hidden: true }), h('span', { className: 'ag-pd-chat-time' }, c.lastSec ? formatProjectTimeAgo(c.lastSec) : ''))
        );
      });
    }
    if (project.chats.length > 0 && query) {
      return [h('div', { className: 'ag-pd-chat-empty' }, L(`没有匹配「${chatQueryRaw}」的对话`, `No conversations matching "${chatQueryRaw}"`))];
    }
    return buildQuickStarters({ project, hasLocalDir, wsStatus, instructions, filesCount });
  }

  function buildDetailFiles({ files }) {
    if (!files.length) {
      return h('div', { className: 'ag-pd-card-muted' }, L('尚未添加参考文件。点右上角 + 或直接把文件拖到这里。', 'No context added yet. Click + or drop files here.'));
    }
    return h(
      'div',
      { className: 'ag-pd-file-list' },
      files.map((f) =>
        h(
          'div',
          { className: 'ag-pd-file-row', draggable: 'true', 'data-ag-pd-drag-file': f.absPath || '' },
          h('button', { type: 'button', className: 'ag-pd-file-name', 'data-ag-pd-reveal-file': f.absPath || '', title: f.absPath || f.name }, f.name),
          h('span', { className: 'ag-pd-file-meta' }, h('span', { className: f.inlined ? 'ag-pm-tag ag-pm-tag-inline' : 'ag-pm-tag' }, f.inlined ? L('自动内联', 'Inline') : L('按需读取', 'On-demand')), h('span', null, f.sizeText || '')),
          h('button', { type: 'button', className: 'ag-pd-file-del', 'data-ag-pd-rm-file': f.relPath, 'aria-label': L('移除文件', 'Remove file') }, '×')
        )
      )
    );
  }

  function buildDetailScheduled({ scheduledTasks }) {
    if (!scheduledTasks.length) {
      return h('div', { className: 'ag-pd-card-muted' }, L('为这个项目设置定期自动执行的任务。', 'Set up recurring tasks for this project.'));
    }
    const formatSchedFreq = (t) => {
      const f = String((t && t.frequency) || 'manual');
      if (f === 'manual') return L('手动', 'Manual');
      if (f === 'hourly') return `${L('每小时', 'Hourly')} :${String(t.minute || 0).padStart(2, '0')}`;
      if (f === 'daily') return `${L('每天', 'Daily')} ${t.time || '09:00'}`;
      if (f === 'weekdays') return `${L('工作日', 'Weekdays')} ${t.time || '09:00'}`;
      if (f === 'weekly') {
        const dowsZh = ['日', '一', '二', '三', '四', '五', '六'];
        const dowsEn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const rawDow = Number(t.dayOfWeek);
        const idx = Number.isFinite(rawDow) ? Math.min(6, Math.max(0, rawDow)) : 1;
        return `${L(`每周${dowsZh[idx]}`, `Weekly ${dowsEn[idx]}`)} ${t.time || '09:00'}`;
      }
      return t.customCron || 'Cron';
    };
    const hasSyncedCron = scheduledTasks.some((t) => t && t.frequency !== 'manual');
    return [
      h(
        'div',
        { className: 'ag-pd-sched-list' },
        scheduledTasks.map((t) => {
          const isAuto = Boolean(t.frequency && t.frequency !== 'manual');
          return h(
            'div',
            { className: 'ag-pd-sched-row', 'data-ag-pd-sched-id': t.id },
            h(
              'button',
              { type: 'button', className: 'ag-pd-sched-main', 'data-ag-pd-edit-sched': t.id, title: t.description || t.name },
              h('div', { className: 'ag-pd-sched-top' }, h('span', { className: 'ag-pd-sched-name' }, t.name), h('span', { className: `ag-pm-tag${isAuto ? ' ag-pm-tag-inline' : ''}` }, formatSchedFreq(t))),
              t.description && h('div', { className: 'ag-pd-sched-desc' }, t.description)
            ),
            h('button', { type: 'button', className: 'ag-pd-sched-run', 'data-ag-pd-run-sched': t.id, title: L('立即运行一次', 'Run now'), 'aria-label': L('立即运行', 'Run now') }, '▶'),
            h('button', { type: 'button', className: 'ag-pd-file-del', 'data-ag-pd-del-sched': t.id, 'aria-label': L('删除定时任务', 'Delete scheduled task') }, '×')
          );
        })
      ),
      hasSyncedCron && h('button', { type: 'button', className: 'ag-pd-sched-auto-link', 'data-ag-pd-open-automations': 'true' }, L('在「自动化任务」中启用与管理 ↗', 'Enable & manage in Automations ↗')),
    ];
  }

  function buildFolderMenu({ allFolders, activeFolder }) {
    if (!pState.projectFolderDropdownOpen) return null;
    const fq = pState.projectFolderSearch.trim().toLowerCase();
    const filteredFolders = allFolders.filter((f) => !fq || f.name.toLowerCase().includes(fq) || f.absPath.toLowerCase().includes(fq));
    return h(
      'div',
      { className: 'ag-pd-folder-menu', 'data-ag-pd-folder-menu': 'true' },
      h('div', { className: 'ag-pd-fm-search' }, renderIcon(SVG_PROJ_SEARCH_ICON), h('input', { id: 'ag-pd-fm-search-input', type: 'search', value: pState.projectFolderSearch, placeholder: L('搜索文件夹…', 'Search folders…') })),
      h(
        'div',
        { className: 'ag-pd-fm-list' },
        filteredFolders.map((fld) =>
          h(
            'div',
            { className: 'ag-pd-fm-item', 'data-selected': fld.absPath === activeFolder.absPath ? 'true' : 'false', 'data-ag-pd-select-folder': fld.absPath },
            h('span', { className: 'ag-pd-fm-icon' }, renderIcon(SVG_PROJ_FOLDER_OPEN)),
            h('div', { className: 'ag-pd-fm-text' }, h('div', { className: 'ag-pd-fm-name' }, fld.name, fld.primary && ' ', fld.primary && h('span', { className: 'ag-pd-fm-badge' }, L('主目录', 'Primary'))), h('div', { className: 'ag-pd-fm-path' }, fld.absPath)),
            !fld.primary && h('button', { type: 'button', className: 'ag-pd-file-del', 'data-ag-pd-rm-folder': fld.absPath, 'aria-label': L('移除文件夹', 'Remove folder') }, '×')
          )
        )
      ),
      h('div', { className: 'ag-pd-fm-divider' }),
      h('button', { type: 'button', className: 'ag-pd-fm-add', 'data-ag-pd-add-folder': 'true' }, renderIcon(SVG_PROJ_FOLDER_ADD), h('span', null, L('添加文件夹', 'Add folder')))
    );
  }

  return {
    emitProjectsEvent,
    fetchProjectWorkspaceStatus,
    bindProjectWorkspaceEvents,
    formatInstructionsPreview,
    buildTopbar,
    buildProjectHero,
    buildWorkspacePulseSection,
    buildQuickActionsStrip,
    buildQuickStarters,
    buildRecentsHeader,
    buildProjectsGridView,
    buildDetailChats,
    buildDetailFiles,
    buildDetailScheduled,
    buildFolderMenu,
  };
}
