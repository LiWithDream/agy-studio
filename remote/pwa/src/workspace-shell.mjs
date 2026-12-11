/**
 * AGY Studio Remote PWA — Workspace Shell DOM Builder & Project Filter Strip
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { btn, clampPaneWidth, clearNode, createSvgIcon, el, getDefaultPaneWidth } from './ui-helpers.mjs';

export function createWorkspaceShellDom({ rootEl, state, layoutButtonLabel, handlers = {} }) {
  clearNode(rootEl);

  const brandDot = el('span.rc-brand-dot');
  const wsPill = el('span.rc-pill');
  const hostPill = el('span.rc-pill.rc-desktop-only.rc-topbar-host');
  const presetPill = el('span.rc-pill.rc-desktop-only.rc-topbar-preset');
  const devicePill = el('span.rc-pill.rc-desktop-only.rc-topbar-device');

  const triggerRefreshSpin = async (targetBtn) => {
    if (!targetBtn || targetBtn.getAttribute('aria-busy') === 'true') return;
    targetBtn.setAttribute('aria-busy', 'true');
    targetBtn.disabled = true;
    const svg = targetBtn.querySelector?.('svg');
    const anim =
      typeof svg?.animate === 'function'
        ? svg.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 680, iterations: Infinity })
        : null;
    try {
      await Promise.all([Promise.resolve(handlers.onRefreshAll?.()), new Promise((r) => setTimeout(r, 680))]);
    } catch {
    } finally {
      try {
        anim?.cancel();
      } catch {}
      targetBtn.disabled = false;
      targetBtn.removeAttribute('aria-busy');
    }
  };

  const sidebarToggleBtn = btn('rc-topbar-icon-btn rc-desktop-only', createSvgIcon('sidebar', { size: 15 }), () => handlers.onToggleSidebar?.(), {
    'aria-label': '折叠或展开会话栏',
    title: '折叠或展开会话栏 (⌘B)',
  });
  const layoutModeBtn = btn('rc-btn is-sm rc-desktop-only rc-topbar-layout', layoutButtonLabel(state.layoutPref), () => handlers.onCycleLayoutMode?.(), {
    title: '切换桌面 / 移动视图适配模式',
  });
  const inboxToggleBadge = el('span.rc-inbox-topbar-badge.rc-hidden', '0');
  const inboxToggleBtn = btn('rc-topbar-icon-btn rc-desktop-only', [el('span', '收件箱'), inboxToggleBadge], () => handlers.onToggleInbox?.(), {
    'aria-label': '打开决策收件箱',
    title: '决策与合入收件箱 (⌘J / Ctrl+J)',
  });
  const overviewToggleBtn = btn(
    'rc-topbar-icon-btn rc-desktop-only',
    [createSvgIcon('overview', { size: 15 }), el('span', '概览')],
    () => handlers.onToggleOverview?.(),
    { title: '折叠或展开右侧 Overview 面板 (⌘.)' }
  );
  const refreshBtn = btn('rc-topbar-icon-btn rc-desktop-only', createSvgIcon('refresh', { size: 15 }), () => triggerRefreshSpin(refreshBtn), {
    'aria-label': '刷新全部数据',
    title: '刷新全部数据',
  });
  const desktopMoreBtn = btn('rc-topbar-icon-btn rc-desktop-only', createSvgIcon('more', { size: 15 }), (ev) => handlers.onToggleMoreMenu?.(ev), {
    'aria-label': '更多设置与连接信息',
    title: '主题、视图、设备与重配对',
  });
  const unpairBtn = btn('rc-btn is-sm is-danger rc-desktop-only rc-topbar-unpair', '重配对', () => handlers.onUnpair?.());
  const mobileRefreshBtn = btn('rc-icon-btn rc-mobile-only', createSvgIcon('refresh', { size: 16 }), () => triggerRefreshSpin(mobileRefreshBtn), {
    'aria-label': '刷新',
    title: '刷新',
  });
  const mkMobileMoreBtn = () =>
    btn('rc-icon-btn rc-mobile-only', createSvgIcon('more', { size: 16 }), (ev) => handlers.onToggleMoreMenu?.(ev), {
      'aria-label': '更多选项',
      title: '更多选项',
    });
  const mobileMoreBtn = mkMobileMoreBtn();
  const moreMenu = el('div.rc-more-menu.rc-hidden', { role: 'menu' });

  const topbar = el(
    'header.rc-topbar',
    el('div.rc-topbar-left', sidebarToggleBtn, brandDot, el('span.rc-topbar-title', 'AGY Studio'), wsPill, hostPill, presetPill),
    el('div.rc-topbar-right', devicePill, layoutModeBtn, inboxToggleBtn, refreshBtn, overviewToggleBtn, desktopMoreBtn, unpairBtn, mobileRefreshBtn, mobileMoreBtn)
  );

  const noticeBar = el('div.rc-notice-bar.rc-hidden');
  const studioStrip = el('div.rc-studio-strip.rc-hidden');
  const projectsDrawer = el('div.rc-projects-drawer.rc-hidden');

  const searchInput = el('input.rc-search', {
    type: 'search',
    placeholder: '搜索会话 (⌘K) / ID…',
    value: state.searchQuery,
    onInput: (ev) => handlers.onSearchInput?.(ev.target.value),
  });
  const newChatBtn = btn('rc-btn is-sm is-primary rc-new-chat-btn', '+ 新会话', () => handlers.onOpenNewChat?.(), { title: '新建会话' });
  const searchRow = el('div.rc-search-row', searchInput, newChatBtn);
  const filterRow = el('div.rc-filter-row');
  const groupRow = el('div.rc-group-row');
  const projFilterRow = el('div.rc-proj-filter-row.rc-hidden');
  const sidebarList = el('div.rc-scroll-list');
  const sidebarProjects = el('div.rc-sidebar-projects.rc-hidden');
  sidebarProjects.addEventListener(
    'wheel',
    (ev) => {
      if (sidebarProjects.scrollWidth <= sidebarProjects.clientWidth) return;
      if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
        sidebarProjects.scrollLeft += ev.deltaY;
        ev.preventDefault();
      }
    },
    { passive: false }
  );

  const mkResizer = (side, name, min, max, now) =>
    el(`div.rc-pane-resizer.is-${side}.rc-desktop-only`, {
      title: `拖拽或方向键调整${name}宽度（双击或按 Enter 重置）`,
      role: 'separator',
      tabindex: '0',
      'aria-label': `调整${name}宽度`,
      'aria-orientation': 'vertical',
      'aria-valuemin': String(min),
      'aria-valuemax': String(max),
      'aria-valuenow': String(now),
    });

  const sidebarResizer = mkResizer('left', '会话栏', 200, 420, 264);
  const overviewResizer = mkResizer('right', '概览栏', 240, 440, 296);

  const bindPaneResizer = (handleEl, kind) => {
    if (!handleEl || typeof window === 'undefined') return;
    const isLeft = kind === 'sidebar';
    const getClampOpts = () => {
      const otherPane = isLeft ? overviewPane : sidebar;
      const otherCollapsed = Boolean(isLeft ? state.overviewCollapsed : state.sidebarCollapsed);
      return {
        viewportWidth: Number(window.innerWidth || 0),
        otherPaneWidth: otherCollapsed ? 0 : Math.round(otherPane.getBoundingClientRect().width) || 0,
        otherCollapsed,
      };
    };
    const commitReset = () => handlers.onResizePane?.(kind, null, { commit: true });
    handleEl.addEventListener('dblclick', commitReset);
    handleEl.addEventListener('keydown', (ev) => {
      const k = ev.key;
      if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'Home' && k !== 'End' && k !== 'Enter' && k !== ' ') return;
      ev.preventDefault();
      if (k === 'Enter' || k === ' ') return commitReset();
      const clampOpts = getClampOpts();
      const targetPane = isLeft ? sidebar : overviewPane;
      const currentW = Math.round(targetPane.getBoundingClientRect().width) || getDefaultPaneWidth(kind, clampOpts.viewportWidth);
      const bounds = clampPaneWidth(kind, currentW, clampOpts);
      if (k === 'Home' || k === 'End') return handlers.onResizePane?.(kind, k === 'Home' ? bounds.min : bounds.max, { commit: true });
      const step = ev.shiftKey ? 32 : 16;
      const delta = (k === 'ArrowRight' ? 1 : -1) * (isLeft ? step : -step);
      handlers.onResizePane?.(kind, clampPaneWidth(kind, currentW + delta, clampOpts).value, { commit: true });
    });
    handleEl.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const pointerId = ev.pointerId;
      try {
        handleEl.setPointerCapture?.(pointerId);
      } catch {}
      const startX = ev.clientX;
      const targetPane = isLeft ? sidebar : overviewPane;
      const clampOpts = getClampOpts();
      const startW = Math.round(targetPane.getBoundingClientRect().width) || getDefaultPaneWidth(kind, clampOpts.viewportWidth);
      rootEl.setAttribute('data-resizing', 'true');
      handleEl.classList.add('is-active');
      let rafId = 0;
      let pendingWidth = startW;
      const flushMove = () => {
        rafId = 0;
        handlers.onResizePane?.(kind, pendingWidth, { commit: false });
      };
      const computeNext = (clientX) => clampPaneWidth(kind, isLeft ? startW + (clientX - startX) : startW - (clientX - startX), clampOpts).value;
      const onMove = (moveEv) => {
        pendingWidth = computeNext(moveEv.clientX);
        if (typeof window.requestAnimationFrame === 'function') {
          if (!rafId) rafId = window.requestAnimationFrame(flushMove);
        } else {
          flushMove();
        }
      };
      const onUp = (upEv) => {
        if (rafId) {
          window.cancelAnimationFrame?.(rafId);
          rafId = 0;
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        try {
          if (handleEl.hasPointerCapture?.(pointerId)) handleEl.releasePointerCapture(pointerId);
        } catch {}
        rootEl.removeAttribute('data-resizing');
        handleEl.classList.remove('is-active');
        handlers.onResizePane?.(kind, computeNext(upEv.clientX), { commit: true });
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  };

  const sidebar = el(
    'aside.rc-sidebar',
    el('div.rc-sidebar-head', searchRow, filterRow, groupRow, projFilterRow),
    sidebarList,
    sidebarProjects,
    sidebarResizer
  );

  const detailTitle = el('h2.rc-detail-title', '请选择一个会话');
  const detailSub = el('div.rc-detail-sub');
  const backBtn = btn('rc-icon-btn rc-back-btn rc-mobile-only', createSvgIcon('back', { size: 19 }), () => handlers.onBackToList?.(), {
    'aria-label': '返回会话列表',
    title: '返回会话列表',
  });

  const detailActionSpecs = [
    ['rc-btn is-sm rc-btn-with-icon rc-desktop-only', 'doc', 13, '文档', '查看当前会话 Markdown 文档 (Artifacts)', () => handlers.onOpenArtifacts?.()],
    ['rc-btn is-sm rc-btn-with-icon rc-desktop-only', 'git', 13, 'Git', '查看仓库 Git 变更与 Diff', () => handlers.onOpenGitDiff?.()],
    ['rc-btn is-sm rc-btn-with-icon rc-desktop-only', '', 0, '回执', '查看当前会话交付回执 (Receipt)', () => handlers.onOpenReceipt?.()],
    ['rc-btn is-sm rc-btn-with-icon rc-desktop-only rc-detail-refresh-btn', 'refresh', 13, '刷新', '拉取当前会话最新快照', () => handlers.onRefreshSelectedSnapshot?.()],
    ['rc-btn is-sm rc-btn-with-icon rc-desktop-only rc-detail-convo-act-btn', 'more', 13, '操作', '会话操作（置顶、重命名、复制、归档）', () => handlers.onOpenSelectedConvoActions?.()],
    ['rc-mobile-pill-btn rc-mobile-only', 'doc', 14, '资料', '文档、Git 与回执', () => handlers.onOpenArtifacts?.(), '查看文档、Git 变更与交付回执'],
    ['rc-mobile-pill-btn rc-mobile-only rc-detail-convo-act-btn', 'pin', 13, '操作', '会话操作', () => handlers.onOpenSelectedConvoActions?.(), '会话操作（置顶、重命名、复制、归档）'],
  ];
  const detailHead = el(
    'div.rc-detail-head',
    backBtn,
    el('div.rc-detail-title-wrap', detailTitle, detailSub),
    el(
      'div.rc-detail-actions',
      ...detailActionSpecs.map(([cls, icon, sz, lbl, title, onClick, aria]) =>
        btn(cls, [icon ? createSvgIcon(icon, { size: sz }) : null, el('span', lbl)], onClick, { title, ...(aria ? { 'aria-label': aria } : {}) })
      ),
      mkMobileMoreBtn()
    )
  );

  const roleBannerText = el('span', '');
  const roleBannerPill = el('span.rc-pill', { 'data-tone': 'info' }, 'OBSERVE');
  const roleBanner = el('div.rc-readonly-banner', roleBannerText, roleBannerPill);

  const timeline = el('div.rc-timeline');
  const scrollFab = btn(
    'rc-scroll-fab rc-hidden',
    [createSvgIcon('arrowDown', { size: 13 }), el('span.rc-desktop-only', '回到底部')],
    () => {
      timeline.scrollTop = timeline.scrollHeight;
      scrollFab.classList.add('rc-hidden');
    },
    { 'aria-label': '回到底部', title: '回到底部' }
  );
  let scrollRafPending = false;
  const syncScrollFab = () => {
    scrollRafPending = false;
    scrollFab.classList.toggle('rc-hidden', timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 140);
  };
  timeline.addEventListener(
    'scroll',
    () => {
      if (typeof requestAnimationFrame === 'function') {
        if (scrollRafPending) return;
        scrollRafPending = true;
        requestAnimationFrame(syncScrollFab);
      } else {
        syncScrollFab();
      }
    },
    { passive: true }
  );
  const timelineWrap = el('div.rc-timeline-wrap', timeline, scrollFab);

  const stepPlanBar = el('div.rc-step-plan-bar.rc-hidden');
  const resumeBanner = el('div.rc-resume-card.rc-hidden');
  const opusBanner = el('div.rc-opus-card.rc-hidden');
  const actionBanner = el('div.rc-action-banner.rc-hidden', { title: '点击关闭提示', onClick: () => handlers.onDismissActionBanner?.() });
  const turboWriteCheckbox = el('input', {
    id: 'rc-turbo-write-ack',
    type: 'checkbox',
    checked: state.turboWriteConfirmed,
    onChange: (ev) => handlers.onToggleTurboWrite?.(Boolean(ev.target.checked)),
  });
  const turboWriteText = el('span', 'TURBO 模式：勾选允许本会话直接执行本机操作');
  const turboWriteLabel = el('label.rc-turbo-inline.rc-hidden', { for: 'rc-turbo-write-ack' }, turboWriteCheckbox, turboWriteText);

  const draftInput = el('textarea.rc-composer-input', {
    rows: '1',
    placeholder: '输入指令继续当前会话（Ctrl/Cmd + Enter 发送，可 Ctrl/Cmd+V 粘贴截图）…',
    value: state.draftText,
    onInput: (ev) => handlers.onDraftInput?.(ev.target.value, ev.target),
    onKeydown: (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault();
        handlers.onSendDraft?.();
      }
    },
    onPaste: (ev) => {
      const items = ev.clipboardData?.items;
      if (!items || !items.length) return;
      const files = [];
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile?.();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        ev.preventDefault();
        handlers.onAttachImageFiles?.(files);
      }
    },
  });

  const mkMediaInput = (attrs) =>
    el('input.rc-hidden', {
      type: 'file',
      ...attrs,
      onChange: (ev) => {
        const files = ev.target?.files ? Array.from(ev.target.files) : [];
        if (files.length > 0) handlers.onAttachImageFiles?.(files);
        if (ev.target) ev.target.value = '';
      },
    });
  const mediaCameraInput = mkMediaInput({ accept: 'image/*', capture: 'environment' });
  const mediaImageInput = mkMediaInput({ accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: 'true' });
  const mediaFileInput = mkMediaInput({ accept: '*/*', multiple: 'true' });

  const sendBtn = btn('rc-btn is-sm is-primary rc-send-btn', '发送', () => handlers.onSendDraft?.());
  const cancelBtn = btn('rc-btn is-sm is-danger rc-cancel-btn', '停止', () => handlers.onCancelConvo?.());
  const composerRow = el('div.rc-composer-row', draftInput, sendBtn, cancelBtn);
  const slashBar = el('div.rc-slash-bar.rc-hidden');
  const mediaStrip = el('div.rc-media-strip.rc-hidden');
  const modelPopover = el('div.rc-model-popover.rc-hidden');
  const contextPopover = el('div.rc-ctx-popover.rc-hidden');
  const attachPopover = el('div.rc-attach-popover.rc-hidden');
  const composerFooter = el('div.rc-composer-footer');

  const composerCard = el(
    'div.rc-composer-card',
    modelPopover,
    contextPopover,
    attachPopover,
    mediaStrip,
    slashBar,
    turboWriteLabel,
    composerRow,
    composerFooter,
    mediaCameraInput,
    mediaImageInput,
    mediaFileInput
  );
  const bottomDock = el('footer.rc-bottom-dock.is-composer', el('div.rc-composer-shell', stepPlanBar, resumeBanner, opusBanner, actionBanner, composerCard));
  const detail = el('section.rc-detail', detailHead, roleBanner, timelineWrap, bottomDock, overviewResizer);
  const overviewPane = el('aside.rc-overview');
  bindPaneResizer(sidebarResizer, 'sidebar');
  bindPaneResizer(overviewResizer, 'overview');

  const mkNavBtn = (tab, content) => btn('rc-mobile-nav-btn', content, () => handlers.onSwitchMobileTab?.(tab));
  const navChatsBtn = mkNavBtn('chats', '会话');
  const navApprovalsBadge = el('span.rc-nav-badge.rc-hidden', '0');
  const navApprovalsBtn = mkNavBtn('approvals', [el('span', '收件箱'), navApprovalsBadge]);
  const navOverviewBtn = mkNavBtn('overview', '概览');
  const mobileNav = el('nav.rc-mobile-nav', { 'aria-label': '移动端主导航' }, navChatsBtn, navApprovalsBtn, navOverviewBtn);

  const newChatModal = el('div.rc-new-chat-host.rc-hidden');
  const convoActionModal = el('div.rc-modal-backdrop.rc-convo-sheet-backdrop.rc-hidden');
  const viewerDrawer = el('div.rc-viewer-host.rc-hidden');
  const inboxHost = el('div.rc-inbox-host.rc-hidden');
  const main = el('main.rc-main', sidebar, detail, overviewPane);
  rootEl.append(topbar, moreMenu, noticeBar, studioStrip, projectsDrawer, main, mobileNav, newChatModal, convoActionModal, viewerDrawer, inboxHost);

  return {
    topbar,
    moreMenu,
    sidebarToggleBtn,
    layoutModeBtn,
    inboxToggleBtn,
    inboxToggleBadge,
    overviewToggleBtn,
    desktopMoreBtn,
    brandDot,
    wsPill,
    hostPill,
    presetPill,
    devicePill,
    noticeBar,
    studioStrip,
    projectsDrawer,
    roleBanner,
    roleBannerText,
    roleBannerPill,
    stepPlanBar,
    resumeBanner,
    opusBanner,
    actionBanner,
    composerCard,
    modelPopover,
    contextPopover,
    attachPopover,
    mediaStrip,
    mediaCameraInput,
    mediaImageInput,
    mediaFileInput,
    composerFooter,
    turboWriteLabel,
    turboWriteText,
    turboWriteCheckbox,
    composerRow,
    slashBar,
    draftInput,
    sendBtn,
    cancelBtn,
    searchInput,
    newChatBtn,
    newChatModal,
    convoActionModal,
    viewerDrawer,
    inboxHost,
    filterRow,
    groupRow,
    projFilterRow,
    sidebarList,
    sidebarProjects,
    detailTitle,
    detailSub,
    timeline,
    scrollFab,
    overviewPane,
    sidebar,
    sidebarResizer,
    overviewResizer,
    mobileNav,
    navChatsBtn,
    navApprovalsBtn,
    navApprovalsBadge,
    navOverviewBtn,
  };
}

export function renderSidebarProjectsBar(refs, state, { onSelectProject } = {}) {
  if (!refs?.sidebarProjects) return;
  clearNode(refs.sidebarProjects);
  const projects = Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [];
  if (projects.length === 0) {
    refs.sidebarProjects.classList.add('rc-hidden');
    return;
  }
  refs.sidebarProjects.classList.remove('rc-hidden');
  const addChip = (label, active, pid) =>
    refs.sidebarProjects.appendChild(btn('rc-chip', label, () => onSelectProject?.(pid), { 'aria-pressed': active ? 'true' : 'false' }));
  addChip('全部项目', !state.selectedProjectId, '');
  for (const proj of projects) {
    const active = state.selectedProjectId === proj.id;
    addChip(proj.name || 'Project', active, active ? '' : proj.id);
  }
}
