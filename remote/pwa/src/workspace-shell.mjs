/**
 * AGY Studio Remote PWA — Workspace Shell DOM Builder & Project Filter Strip
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { btn, btnSm, clampPaneWidth, clearNode, createSvgIcon, div, el, getDefaultPaneWidth, pill, setHidden, span } from './ui-helpers.mjs';
import { pinnedProjectsFirst } from './project-pins.mjs';

export function createWorkspaceShellDom({ rootEl, state, layoutButtonLabel, handlers = {} }) {
  clearNode(rootEl);

  const brandDot = span('rc-brand-dot');
  const wsPill = pill(null, null, 'rc-ws-pill');
  const hostPill = span('rc-pill rc-desktop-only rc-topbar-host');
  const presetPill = span('rc-pill rc-desktop-only rc-topbar-preset');
  const devicePill = span('rc-pill rc-desktop-only rc-topbar-device');

  const topIconBtn = (cls, aria, title, onClick, ...kids) =>
    btn(cls, null, onClick, { ...(aria ? { 'aria-label': aria } : {}), ...(title ? { title } : {}) }, ...kids);
  const sidebarToggleBtn = topIconBtn('rc-topbar-icon-btn rc-desktop-only', '折叠或展开会话栏', '折叠或展开会话栏 (⌘B)', () => handlers.onToggleSidebar?.(), createSvgIcon('sidebar', { size: 15 }));
  const layoutModeBtn = btnSm('rc-desktop-only rc-topbar-layout', layoutButtonLabel(state.layoutPref), () => handlers.onCycleLayoutMode?.(), { title: '切换桌面 / 移动视图适配模式' });
  const inboxToggleBadge = span('rc-inbox-topbar-badge rc-hidden', '0');
  const inboxToggleBtn = topIconBtn('rc-topbar-icon-btn rc-desktop-only', '打开决策收件箱', '决策与合入收件箱 (⌘J / Ctrl+J)', () => handlers.onToggleInbox?.(), span('', '收件箱'), inboxToggleBadge);
  const overviewToggleBtn = topIconBtn('rc-topbar-icon-btn rc-desktop-only', '', '折叠或展开右侧 Overview 面板 (⌘.)', () => handlers.onToggleOverview?.(), createSvgIcon('overview', { size: 15 }), span('', '概览'));

  const triggerRefreshSpin = async (btn) => {
    if (!btn || btn.getAttribute('aria-busy') === 'true') return;
    btn.setAttribute('aria-busy', 'true');
    btn.disabled = true;
    const svg = btn.querySelector?.('svg');
    const anim =
      typeof svg?.animate === 'function'
        ? svg.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
            duration: 680,
            iterations: Infinity,
          })
        : null;
    try {
      await Promise.all([
        Promise.resolve(handlers.onRefreshAll?.()),
        new Promise((r) => setTimeout(r, 680)),
      ]);
    } catch {
    } finally {
      try {
        anim?.cancel();
      } catch {}
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  };

  const refreshBtn = topIconBtn('rc-topbar-icon-btn rc-topbar-act-btn rc-desktop-only', '刷新全部数据', '刷新全部数据', () => triggerRefreshSpin(refreshBtn), createSvgIcon('refresh', { size: 16 }));
  const desktopMoreBtn = topIconBtn('rc-topbar-icon-btn rc-topbar-act-btn rc-desktop-only', '更多设置与连接信息', '主题、视图、设备与重配对', (ev) => handlers.onToggleMoreMenu?.(ev), createSvgIcon('more', { size: 17 }));
  const unpairBtn = btnSm('is-danger rc-desktop-only rc-topbar-unpair', '重配对', () => handlers.onUnpair?.());
  const mobileRefreshBtn = topIconBtn('rc-icon-btn rc-topbar-act-btn rc-mobile-only', '刷新', '刷新', () => triggerRefreshSpin(mobileRefreshBtn), createSvgIcon('refresh', { size: 17 }));
  const mobileMoreBtn = topIconBtn('rc-icon-btn rc-topbar-act-btn rc-mobile-only', '更多选项', '更多选项', (ev) => handlers.onToggleMoreMenu?.(ev), createSvgIcon('more', { size: 20 }));

  const moreMenu = el('div', { className: 'rc-more-menu rc-hidden', role: 'menu' });

  const initEngine = state.activeEngine === 'codex' ? 'codex' : 'agy';
  const initEngineLabel = initEngine === 'codex' ? 'Codex' : 'AGY';
  const initEngineTip = initEngine === 'codex' ? '当前 Codex，点击切换至 AGY Studio' : '当前 AGY，点击切换至 Codex';
  const engineBadge = el(
    'button',
    {
      type: 'button',
      className: 'rc-engine-badge is-switcher',
      'data-engine': initEngine,
      title: initEngineTip,
      'aria-label': initEngineTip,
      onClick: () => handlers.onToggleEngine?.(),
    },
    span('rc-engine-badge-dot'),
    span('rc-engine-badge-text', initEngineLabel),
    createSvgIcon('swap', { size: 11, className: 'rc-svg-icon rc-engine-badge-swap' })
  );
  const detailEngineBadge = el('span', { className: 'rc-engine-badge is-compact', 'data-engine': initEngine, text: initEngineLabel });
  for (const badge of [engineBadge, detailEngineBadge]) setHidden(badge, state.codex?.cdpAvailability !== 'ready');
  const brandTitle = span('rc-topbar-title', 'AGY Studio');
  const topbar = el(
    'header',
    { className: 'rc-topbar' },
    div('rc-topbar-left', sidebarToggleBtn, brandDot, brandTitle, engineBadge, wsPill, hostPill, presetPill),
    div('rc-topbar-right', devicePill, layoutModeBtn, inboxToggleBtn, refreshBtn, overviewToggleBtn, desktopMoreBtn, unpairBtn, mobileRefreshBtn, mobileMoreBtn)
  );

  const noticeBar = div('rc-notice-bar rc-hidden');
  const studioStrip = div('rc-studio-strip rc-hidden');
  const projectsDrawer = div('rc-projects-drawer rc-hidden');

  const searchInput = el('input', {
    className: 'rc-search',
    type: 'search',
    placeholder: '搜索会话 (⌘K) / ID…',
    value: state.searchQuery,
    onInput: (ev) => handlers.onSearchInput?.(ev.target.value),
  });

  const newChatBtn = btnSm('is-primary rc-new-chat-btn', '+ 新会话', () => handlers.onOpenNewChat?.(), { title: '新建会话' });
  const searchRow = div('rc-search-row', searchInput, newChatBtn);
  const filterRow = div('rc-filter-row');
  const groupRow = div('rc-group-row');
  const projFilterRow = div('rc-proj-filter-row rc-hidden');
  const sidebarList = div('rc-scroll-list');
  const sidebarProjects = div('rc-sidebar-projects rc-hidden');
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
  const sidebarResizer = el('div', {
    className: 'rc-pane-resizer is-left rc-desktop-only',
    title: '拖拽或方向键调整会话栏宽度（双击或按 Enter 重置）',
    role: 'separator',
    tabindex: '0',
    'aria-label': '调整会话栏宽度',
    'aria-orientation': 'vertical',
    'aria-valuemin': '200',
    'aria-valuemax': '420',
    'aria-valuenow': '264',
  });
  const bindPaneResizer = (handleEl, kind) => {
    if (!handleEl || typeof window === 'undefined') return;
    const getClampOpts = () => {
      const otherPane = kind === 'sidebar' ? overviewPane : sidebar;
      const otherCollapsed = kind === 'sidebar' ? Boolean(state.overviewCollapsed) : Boolean(state.sidebarCollapsed);
      const otherPaneWidth = otherCollapsed ? 0 : Math.round(otherPane.getBoundingClientRect().width) || 0;
      return {
        viewportWidth: Number(window.innerWidth || 0),
        otherPaneWidth,
        otherCollapsed,
      };
    };
    const commitReset = () => handlers.onResizePane?.(kind, null, { commit: true });
    handleEl.addEventListener('dblclick', commitReset);
    handleEl.addEventListener('keydown', (ev) => {
      const k = ev.key;
      if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'Home' && k !== 'End' && k !== 'Enter' && k !== ' ') {
        return;
      }
      ev.preventDefault();
      if (k === 'Enter' || k === ' ') {
        commitReset();
        return;
      }
      const clampOpts = getClampOpts();
      const targetPane = kind === 'sidebar' ? sidebar : overviewPane;
      const fallback = getDefaultPaneWidth(kind, clampOpts.viewportWidth);
      const currentW = Math.round(targetPane.getBoundingClientRect().width) || fallback;
      const bounds = clampPaneWidth(kind, currentW, clampOpts);
      if (k === 'Home') {
        handlers.onResizePane?.(kind, bounds.min, { commit: true });
        return;
      }
      if (k === 'End') {
        handlers.onResizePane?.(kind, bounds.max, { commit: true });
        return;
      }
      const step = ev.shiftKey ? 32 : 16;
      const delta = k === 'ArrowRight' ? (kind === 'sidebar' ? step : -step) : kind === 'sidebar' ? -step : step;
      const next = clampPaneWidth(kind, currentW + delta, clampOpts);
      handlers.onResizePane?.(kind, next.value, { commit: true });
    });
    handleEl.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const pointerId = ev.pointerId;
      try {
        handleEl.setPointerCapture?.(pointerId);
      } catch {}
      const startX = ev.clientX;
      const targetPane = kind === 'sidebar' ? sidebar : overviewPane;
      const clampOpts = getClampOpts();
      const fallback = getDefaultPaneWidth(kind, clampOpts.viewportWidth);
      const startW = Math.round(targetPane.getBoundingClientRect().width) || fallback;
      rootEl.setAttribute('data-resizing', 'true');
      handleEl.classList.add('is-active');
      let rafId = 0;
      let pendingWidth = startW;
      const flushMove = () => {
        rafId = 0;
        handlers.onResizePane?.(kind, pendingWidth, { commit: false });
      };
      const computeNext = (clientX) => {
        const dx = clientX - startX;
        return clampPaneWidth(kind, kind === 'sidebar' ? startW + dx : startW - dx, clampOpts).value;
      };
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
    'aside',
    { className: 'rc-sidebar' },
    el('div', { className: 'rc-sidebar-head' }, searchRow, filterRow, groupRow, projFilterRow),
    sidebarList,
    sidebarProjects,
    sidebarResizer
  );

  const detailTitle = el('h2', { className: 'rc-detail-title', text: '请选择一个会话' });
  const detailSub = div('rc-detail-sub', detailEngineBadge);
  const backBtn = topIconBtn('rc-icon-btn rc-back-btn rc-mobile-only', '返回会话列表', '返回会话列表', () => handlers.onBackToList?.(), createSvgIcon('back', { size: 19 }));
  const deskAct = (cls, ico, lbl, title, fn) =>
    btnSm(`rc-btn-with-icon rc-desktop-only${cls ? ` ${cls}` : ''}`, null, fn, { title }, ico ? createSvgIcon(ico, { size: 13 }) : null, span('', lbl));
  const mobPill = (cls, ico, lbl, aria, title, fn) =>
    btn(`rc-mobile-pill-btn rc-mobile-only${cls ? ` ${cls}` : ''}`, null, fn, { 'aria-label': aria, title }, createSvgIcon(ico, { size: 14 }), span('', lbl));

  const detailHead = div(
    'rc-detail-head',
    backBtn,
    div('rc-detail-title-wrap', detailTitle, detailSub),
    div(
      'rc-detail-actions',
      deskAct('', 'doc', '文档', '查看当前会话 Markdown 文档 (Artifacts)', () => handlers.onOpenArtifacts?.()),
      deskAct('', 'git', 'Git', '查看仓库 Git 变更与 Diff', () => handlers.onOpenGitDiff?.()),
      deskAct('', '', '回执', '查看当前会话交付回执 (Receipt)', () => handlers.onOpenReceipt?.()),
      deskAct('rc-detail-refresh-btn', 'refresh', '刷新', '拉取当前会话最新快照', () => handlers.onRefreshSelectedSnapshot?.()),
      mobPill('', 'doc', '资料', '查看文档、Git 变更与交付回执', '文档、Git 与回执', () => handlers.onOpenArtifacts?.()),
      topIconBtn('rc-icon-btn rc-detail-more-btn rc-detail-convo-act-btn', '会话操作', '会话操作（置顶、重命名、复制、归档）', (ev) => handlers.onOpenSelectedConvoActions?.(ev), createSvgIcon('more', { size: 20 }))
    )
  );

  const roleBanner = div('rc-readonly-banner');
  const roleBannerText = span('', '');
  const roleBannerPill = pill('OBSERVE', 'info');
  roleBanner.append(roleBannerText, roleBannerPill);

  const timeline = div('rc-timeline');
  const scrollFab = btn('rc-scroll-fab rc-hidden', null, () => { timeline.scrollTop = timeline.scrollHeight; setHidden(scrollFab, true); }, { 'aria-label': '回到底部', title: '回到底部' }, createSvgIcon('arrowDown', { size: 13 }), span('rc-desktop-only', '回到底部'));
  let scrollRafPending = false;
  const syncScrollFab = () => {
    scrollRafPending = false;
    setHidden(scrollFab, timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 140);
  };
  timeline.addEventListener('scroll', () => { if (typeof requestAnimationFrame === 'function') { if (!scrollRafPending) { scrollRafPending = true; requestAnimationFrame(syncScrollFab); } } else syncScrollFab(); }, { passive: true });
  const timelineWrap = div('rc-timeline-wrap', timeline, scrollFab);

  const stepPlanBar = div('rc-step-plan-bar rc-hidden');
  const codexQueueBar = div('rc-codex-queue-host rc-hidden');
  const resumeBanner = div('rc-resume-card rc-hidden');
  const opusBanner = div('rc-opus-card rc-hidden');
  const actionBanner = el('div', { className: 'rc-action-banner rc-hidden', title: '点击关闭提示', onClick: () => handlers.onDismissActionBanner?.() });
  const turboWriteCheckbox = el('input', { id: 'rc-turbo-write-ack', type: 'checkbox', checked: state.turboWriteConfirmed, onChange: (ev) => handlers.onToggleTurboWrite?.(Boolean(ev.target.checked)) });
  const turboWriteText = span('', 'TURBO 模式：勾选允许本会话直接执行本机操作');
  const turboWriteLabel = el('label', { className: 'rc-turbo-inline rc-hidden', for: 'rc-turbo-write-ack' }, turboWriteCheckbox, turboWriteText);

  const draftInput = el('textarea', {
    className: 'rc-composer-input',
    rows: '1',
    placeholder: '输入指令继续当前会话（Ctrl/Cmd + Enter 发送，可 Ctrl/Cmd+V 粘贴截图）…',
    value: state.draftText,
    onInput: (ev) => handlers.onDraftInput?.(ev.target.value, ev.target),
  });
  draftInput.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      handlers.onSendDraft?.();
    }
  });
  draftInput.addEventListener('compositionend', (ev) => {
    handlers.onDraftInput?.(ev.target.value, ev.target);
  });
  draftInput.addEventListener('blur', (ev) => {
    handlers.onDraftBlur?.(ev.target.value, ev.target);
  });
  draftInput.addEventListener('paste', (ev) => {
    const pastedText = ev.clipboardData?.getData?.('text/plain') || '';
    const items = ev.clipboardData?.items;
    const files = [];
    if (items && items.length) {
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile?.();
          if (f) files.push(f);
        }
      }
    }
    if (files.length === 0 && !pastedText && ev.clipboardData?.files?.length) {
      for (const f of ev.clipboardData.files) if (f) files.push(f);
    }
    if (files.length > 0) {
      if (!pastedText) ev.preventDefault();
      handlers.onAttachImageFiles?.(files);
    }
  });

  const mkFileInput = (accept, extra) =>
    el('input', {
      type: 'file',
      accept,
      className: 'rc-hidden',
      ...extra,
      onChange: (ev) => {
        const files = ev.target?.files ? Array.from(ev.target.files) : [];
        if (files.length > 0) handlers.onAttachImageFiles?.(files);
        if (ev.target) ev.target.value = '';
      },
    });
  const mediaCameraInput = mkFileInput('image/*', { capture: 'environment' });
  const mediaImageInput = mkFileInput('image/png,image/jpeg,image/webp,image/gif', { multiple: 'true' });
  const mediaFileInput = mkFileInput('*/*', { multiple: 'true' });

  const sendBtn = btnSm('is-primary rc-send-btn', '发送', () => handlers.onSendDraft?.());
  const cancelBtn = btnSm('is-danger rc-cancel-btn', '停止', () => handlers.onCancelConvo?.());
  const composerRow = div('rc-composer-row', draftInput, sendBtn, cancelBtn);
  const slashBar = div('rc-slash-bar rc-hidden');
  const mediaStrip = div('rc-media-strip rc-hidden');
  const modelPopover = div('rc-model-popover rc-hidden');
  const contextPopover = div('rc-ctx-popover rc-hidden');
  const attachPopover = div('rc-attach-popover rc-hidden');
  const composerFooter = div('rc-composer-footer');

  const composerCard = div('rc-composer-card', modelPopover, contextPopover, attachPopover, mediaStrip, slashBar, turboWriteLabel, composerRow, composerFooter, mediaCameraInput, mediaImageInput, mediaFileInput);
  const bottomDock = el('footer', { className: 'rc-bottom-dock is-composer' }, div('rc-composer-shell', stepPlanBar, codexQueueBar, resumeBanner, opusBanner, actionBanner, composerCard));

  const overviewResizer = el('div', {
    className: 'rc-pane-resizer is-right rc-desktop-only', title: '拖拽或方向键调整概览栏宽度（双击或按 Enter 重置）',
    role: 'separator', tabindex: '0', 'aria-label': '调整概览栏宽度', 'aria-orientation': 'vertical',
    'aria-valuemin': '240', 'aria-valuemax': '440', 'aria-valuenow': '296',
  });
  const detail = el('section', { className: 'rc-detail' }, detailHead, roleBanner, timelineWrap, bottomDock, overviewResizer);
  const overviewPane = el('aside', { className: 'rc-overview' });
  bindPaneResizer(sidebarResizer, 'sidebar'); bindPaneResizer(overviewResizer, 'overview');

  const navChatsBtn = btn('rc-mobile-nav-btn', '会话', () => handlers.onSwitchMobileTab?.('chats'));
  const navApprovalsBadge = span('rc-nav-badge rc-hidden', '0');
  const navApprovalsBtn = btn('rc-mobile-nav-btn', null, () => handlers.onSwitchMobileTab?.('approvals'), null, span('', '收件箱'), navApprovalsBadge);
  const navOverviewBtn = btn('rc-mobile-nav-btn', '概览', () => handlers.onSwitchMobileTab?.('overview'));
  const mobileNav = el('nav', { className: 'rc-mobile-nav', 'aria-label': '移动端主导航' }, navChatsBtn, navApprovalsBtn, navOverviewBtn);

  const newChatModal = div('rc-new-chat-host rc-hidden');
  const convoActionModal = div('rc-modal-backdrop rc-convo-sheet-backdrop rc-hidden');
  const viewerDrawer = div('rc-viewer-host rc-hidden');
  const inboxHost = div('rc-inbox-host rc-hidden');
  const main = el('main', { className: 'rc-main' }, sidebar, detail, overviewPane);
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
    brandTitle,
    engineBadge,
    detailEngineBadge,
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
    codexQueueBar,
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
  refs.sidebarProjects.appendChild(
    el('button', {
      type: 'button',
      className: 'rc-chip',
      'aria-pressed': !state.selectedProjectId ? 'true' : 'false',
      text: '全部项目',
      onClick: () => onSelectProject?.(''),
    })
  );
  for (const proj of pinnedProjectsFirst(projects, state.pinnedProjectIds)) {
    const active = state.selectedProjectId === proj.id;
    refs.sidebarProjects.appendChild(
      el('button', {
        type: 'button',
        className: 'rc-chip',
        'aria-pressed': active ? 'true' : 'false',
        text: proj.name || 'Project',
        onClick: () => onSelectProject?.(active ? '' : proj.id),
      })
    );
  }
}
