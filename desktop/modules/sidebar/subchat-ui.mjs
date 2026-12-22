/** Sidebar inline sub-chat trees, orphan Task Trees fallback & unified Sub-chat manager popover (`#agy-subchat-menu`). */
import {
  appendNode, dropAttr, elementById, eventGroup, findAll, findOne, h, iconPendingGlyph, nearest, pageElements,
  readAttr, rectOf, setAttr, setChildren, stopEvent, ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED, ATTR_MAGA_OWN,
  UI_AG_CLAUDE_RECENT_SECTION, UI_AG_CLAUDE_SUBCHAT_SECTION, UI_AG_CLAUDE_UNREAD_DOT, UI_AGY_SUBCHAT_MENU,
} from '../../core/dom.mjs';
import { loadJsonSet, saveJson, summariesOf, summaryEntries, summaryGet, trimText } from '../../core/env.mjs';
import { discoverComposerContextFromInputBox, getMainComposerBox } from '../../core/composer-dom.mjs';
import { rpcReady } from '../../core/ui-helpers.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import {
  buildSubchatTags, buildSubchatTrees, detectProjectSeriesGroups, detectSubchatSeriesPrefix, formatSubchatAge,
  matchBatchSubchatCandidates, resolveSubchatParentId, stripSubchatTrackTitle,
} from '../../../studio/shared/subchat-tree.mjs';
import { formatRunningStatusTooltip, renderRunningGlyphEl } from '../sidebar-status.mjs';

const EXPANDED_KEY = 'ag_subchat_expanded_v1';
const OWNED = { [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1' };

export function createSubchatUi(rt, deps = {}) {
  const { FEAT, L, state: rtState, persistUiPrefsToDaemon, later } = rt;
  const {
    findSidebarBindings, navigateSidebarConversation, mutateRecentConversationAnnotation,
    scheduleSidebarSync, mountBeforeHost, isSidebarVisibleSummary, readSidebarListControl, classifySidebarConversation,
  } = deps;
  const expanded = loadJsonSet(EXPANDED_KEY);
  const autoUnpaginated = new Set();
  let relations = {}, lastListAt = 0, listInflight = false, lastSecSig = '', lastState = null, lastActiveCid = '', menuState = null;
  let cached = { trees: [], parentByChild: new Map(), treeByParent: new Map() };

  const btn = (cls, props, ...children) => h('button', { type: 'button', className: cls, ...props }, ...children);
  const saveExpanded = () => saveJson(EXPANDED_KEY, [...expanded].slice(-64));
  const toggleExpanded = (cid) => {
    if (!cid) return;
    if (expanded.has(cid)) expanded.delete(cid); else expanded.add(cid);
    saveExpanded(); lastSecSig = ''; scheduleSidebarSync?.();
  };
  const nav = (cid) => {
    if (!cid) return;
    closeMenu();
    if (rtState.projectsViewOpen) rt.projects?.closeProjectsView?.();
    navigateSidebarConversation?.(cid, findSidebarBindings?.());
    scheduleSidebarSync?.();
  };
  function refreshRelations(force = false) {
    if (rtState.disposed || listInflight || !rpcReady() || (!force && Date.now() - lastListAt < 15000)) return;
    listInflight = true; lastListAt = Date.now();
    desktopRpc.conversation.subchat.list({}).then((res) => {
      listInflight = false;
      if (rtState.disposed || !res?.ok || !res.relations || typeof res.relations !== 'object') return;
      relations = res.relations; lastSecSig = ''; scheduleSidebarSync?.();
    }, () => { listInflight = false; });
  }
  function buildTrees(state, statuses, activeId, bindings) {
    lastState = state; lastActiveCid = activeId || ''; refreshRelations(false);
    let merged = statuses;
    if (classifySidebarConversation && state) {
      const focused = typeof document === 'undefined' || (document.hasFocus?.() ?? true);
      merged = new Map(statuses || []);
      for (const [cid, rel] of Object.entries(relations || {})) {
        if (!rel || rel.unlinked || merged.has(cid)) continue;
        const sum = summaryGet(state, cid);
        const cls = sum && !sum.annotations?.archived ? classifySidebarConversation(cid, sum, state, activeId, focused) : null;
        if (cls) merged.set(cid, cls);
      }
    }
    return (cached = buildSubchatTrees({ summaries: summariesOf(state), relationMap: relations, statuses: merged, activeCid: activeId, projectLabels: bindings?.projectLabels }));
  }
  const getParentId = (cid) => cached.parentByChild.get(cid) || resolveSubchatParentId(cid, summaryGet(lastState, cid), relations) || '';
  const getTree = (parentCid) => cached.treeByParent.get(parentCid) || null;
  async function applyLink(parentCid, parentTitle, projectId, items, archived, bindings) {
    const state = bindings?.store?.getState?.() || lastState, nextRel = { ...relations };
    for (const it of items) {
      mutateRecentConversationAnnotation?.(it.id, archived ? { archived: true } : { tags: buildSubchatTags(summaryGet(state, it.id)?.annotations?.tags, parentCid, it.track || '') }, bindings);
      nextRel[it.id] = parentCid
        ? { ...(nextRel[it.id] || {}), parentCid, parentTitle, projectId: it.projectId || projectId, title: it.title || '', track: it.track || '', archived, unlinked: false, updatedAt: Date.now() }
        : { ...(nextRel[it.id] || {}), unlinked: true };
    }
    relations = nextRel; lastSecSig = '';
    if (parentCid && !archived) { expanded.add(parentCid); saveExpanded(); }
    scheduleSidebarSync?.();
    if (!rpcReady()) return;
    await desktopRpc.conversation.subchat.link({ parentCid: parentCid || '', parentTitle, projectId, children: items.map((it) => ({ cid: it.id, title: it.title || '', track: it.track || '', archived })) }).catch(() => {});
    refreshRelations(true);
  }
  const linkChats = (parentCid, parentTitle, childItems, bindings = findSidebarBindings?.()) => {
    const items = (Array.isArray(childItems) ? childItems : []).filter((it) => it?.id);
    if (items.length) return applyLink(parentCid || '', parentTitle || '', items[0]?.projectId || '', items, false, bindings);
  };
  const foldCompleted = (tree, bindings = findSidebarBindings?.()) => {
    const targets = (tree?.children || []).filter((c) => !c.archived && (c.statusKind === 'idle' || c.statusKind === 'unread'));
    if (targets.length) return applyLink(tree.id, tree.title, tree.projectId || '', targets, true, bindings);
  };

  async function collectToComposer(parentCid, tree) {
    if (!rpcReady()) return;
    const res = await desktopRpc.conversation.subchat.collect({ parentCid, parentTitle: tree?.title || '', children: tree?.children || [], lang: FEAT.i18n ? 'zh' : 'en' }).catch(() => null);
    const text = trimText(res?.digestPrompt);
    if (!text) return rt.projects?.showProjectsFloatingNotice?.(L('暂无可汇总的子对话进展', 'No sub-chat progress to collect'));
    const box = getMainComposerBox(), ctx = box ? discoverComposerContextFromInputBox(box) : null;
    if (ctx && rt.inlineUndo?.setComposerText) {
      try { rt.inlineUndo.setComposerText(ctx, text); return rt.projects?.showProjectsFloatingNotice?.(L('已汇总子对话进展到输入框', 'Sub-chat progress inserted')); } catch {}
    }
    try { await navigator.clipboard?.writeText?.(text); } catch {}
    rt.projects?.showProjectsFloatingNotice?.(L('已复制子对话汇总到剪贴板', 'Sub-chat digest copied'));
  }

  const renderGlyph = (kind, subkind) => kind === 'pending'
    ? h('span', { className: 'ag-row-status-glyph', 'data-kind': 'pending', 'data-subkind': subkind || 'bell' }, iconPendingGlyph(subkind || 'bell'))
    : kind === 'running'
      ? h('span', { className: 'ag-row-status-glyph', 'data-kind': 'running', 'data-subkind': subkind || 'orbit' }, renderRunningGlyphEl(subkind || 'orbit'))
      : kind === 'unread' ? h('span', { className: UI_AG_CLAUDE_UNREAD_DOT }) : null;
  const renderChildRow = (c, activeId, bindings, rowCls) => {
    const age = formatSubchatAge(c.updatedAt, L('刚刚', 'now'));
    const tip = c.statusKind === 'running' ? `${c.title}\n${formatRunningStatusTooltip(c.status, L)}`
      : c.statusKind === 'pending' ? `${L('待处理', 'Pending')} · ${c.title}` : c.title;
    const meta = c.archived ? [h('span', { className: 'ag-subchat-archived-tag' }, L('已收纳', 'Folded'))]
      : (c.statusKind === 'pending' || c.statusKind === 'running') ? [renderGlyph(c.statusKind, c.status?.subkind)]
      : [c.statusKind === 'unread' && renderGlyph('unread'), age && h('span', { className: 'ag-subchat-age' }, age)];
    return h('div', { className: rowCls, 'data-active': String(c.id === activeId), 'data-archived': c.archived ? '1' : '0' },
      btn('ag-subchat-child-main', { title: tip, onClick() { nav(c.id); } }, h('span', { className: 'ag-subchat-child-title' }, stripSubchatTrackTitle(c.title, c.track))),
      h('span', { className: 'ag-subchat-meta' }, ...meta),
      btn('ag-subchat-detach', { title: L('解除从属', 'Detach'), onClick(e) { stopEvent(e); linkChats('', '', [c], bindings); } }, '×'));
  };

  function clearInlineRows() {
    pageElements('.ag-inline-subchat-drawer[data-maga-own="1"], .ag-row-subchat-toggle[data-maga-own="1"], .ag-row-subchat-act[data-maga-own="1"], .ag-native-kebab-subchat[data-maga-own="1"]').forEach((el) => el.remove());
    pageElements('[data-sidebar-row-id][data-ag-subchat-collapsed-row]').forEach((el) => dropAttr(el, 'data-ag-subchat-collapsed-row'));
  }

  function syncNativeRows({ sidebar, trees = [], treeByParent, parentByChild, activeId, bindings } = {}) {
    lastActiveCid = activeId || '';
    if (!rt.studioCssReady || !sidebar) { clearInlineRows(); return { visibleParentIds: new Set() }; }
    const listCtrl = readSidebarListControl?.(sidebar);
    const visibleRowIds = new Set();
    if (Array.isArray(listCtrl?.items)) {
      for (const it of listCtrl.items) if (it?.type === 'row') visibleRowIds.add(it.cascadeId || it.conversationId || it.id);
    }
    const rows = findAll(sidebar, '[data-testid="conversation-row-sidebar"][data-cascade-id]');
    for (const row of rows) { const id = readAttr(row, 'data-cascade-id'); if (id) visibleRowIds.add(id); }
    if (Array.isArray(listCtrl?.items) && typeof listCtrl.onTogglePagination === 'function') {
      for (const t of trees) {
        if (visibleRowIds.has(t.id) || autoUnpaginated.has(t.id) || !t.projectId || !t.children.some((c) => visibleRowIds.has(c.id))) continue;
        const sm = listCtrl.items.find((it) => it?.type === 'show-more' && it.groupId === t.projectId && !/^show less$|^收起$/i.test(String(it.label || '').trim()));
        if (sm) { autoUnpaginated.add(t.id); try { listCtrl.onTogglePagination(t.projectId); } catch {} }
      }
    }
    for (const row of rows) {
      const cid = readAttr(row, 'data-cascade-id'), rowWrap = nearest(row, '[data-sidebar-row-id]'), secId = readAttr(rowWrap, 'data-sidebar-section-id');
      const actions = findOne(row, '.agy-row-actions');
      if (actions && !cid.startsWith('rc~')) {
        let actBtn = findOne(actions, ':scope > .ag-row-subchat-act[data-maga-own="1"]');
        if (!actBtn) {
          actBtn = btn('ag-row-subchat-act', { ...OWNED, title: L('子对话管理 / 归入主对话', 'Sub-chats / Link to parent'), 'aria-label': L('子对话管理', 'Manage sub-chats') }, '⎇');
          actBtn.addEventListener('click', (e) => {
            stopEvent(e);
            const curRow = nearest(e.currentTarget, '[data-testid="conversation-row-sidebar"][data-cascade-id]');
            const curId = readAttr(curRow, 'data-cascade-id'), wrap = nearest(curRow, '[data-sidebar-row-id]'), sid = readAttr(wrap, 'data-sidebar-section-id');
            openMenu(rectOf(e.currentTarget), { curCid: curId, projectId: summaryGet(lastState, curId)?.trajectoryMetadata?.projectId || (sid && sid !== 'pinned' && sid !== 'standalone' ? sid : '') });
          });
          actions.insertBefore(actBtn, actions.firstChild);
        }
      }
      const pCid = parentByChild?.get(cid);
      if (rowWrap) {
        if (pCid && secId !== 'pinned' && visibleRowIds.has(pCid)) setAttr(rowWrap, 'data-ag-subchat-collapsed-row', '1');
        else dropAttr(rowWrap, 'data-ag-subchat-collapsed-row');
      }
      const tree = treeByParent?.get(cid);
      const titleRow = findOne(row, '.truncate')?.parentElement || row;
      let toggle = findOne(row, '.ag-row-subchat-toggle[data-maga-own="1"]');
      if (tree?.counts?.total > 0) {
        const isOpen = expanded.has(cid);
        if (!toggle) {
          toggle = btn('ag-row-subchat-toggle', { ...OWNED, onClick(e) { stopEvent(e); toggleExpanded(readAttr(nearest(e.currentTarget, '[data-cascade-id]'), 'data-cascade-id')); } }, isOpen ? '▾' : '▸');
          titleRow.insertBefore(toggle, titleRow.firstChild);
        }
        setAttr(toggle, ATTR_ARIA_EXPANDED, String(isOpen));
        setAttr(toggle, 'title', L(isOpen ? '收起子对话' : '展开子对话', isOpen ? 'Collapse sub-chats' : 'Expand sub-chats'));
        if (toggle.textContent !== (isOpen ? '▾' : '▸')) toggle.textContent = isOpen ? '▾' : '▸';
        let drawer = rowWrap && findOne(rowWrap, ':scope > .ag-inline-subchat-drawer[data-maga-own="1"]');
        if (isOpen && rowWrap) {
          if (!drawer) { drawer = h('div', { className: 'ag-inline-subchat-drawer', ...OWNED }); appendNode(rowWrap, drawer); }
          const sig = JSON.stringify([FEAT.i18n, activeId, Math.floor(Date.now() / 60000), tree.children.map((c) => [c.id, c.title, c.track, c.statusKind, c.status?.subkind, c.archived, c.updatedAt])]);
          if (setAttr(drawer, 'data-ag-sig', sig)) setChildren(drawer, tree.children.map((c) => renderChildRow(c, activeId, bindings, 'ag-inline-subchat-row')));
        } else drawer?.remove();
      } else {
        toggle?.remove();
        if (rowWrap) findOne(rowWrap, ':scope > .ag-inline-subchat-drawer[data-maga-own="1"]')?.remove();
      }
    }
    const visibleParentIds = new Set();
    if (treeByParent) for (const pid of treeByParent.keys()) if (visibleRowIds.has(pid)) visibleParentIds.add(pid);
    return { visibleParentIds };
  }

  function syncSidebarSection({ trees, activeId, host, bindings, visibleParentIds }) {
    const list = visibleParentIds ? (trees || []).filter((t) => !visibleParentIds.has(t.id)) : (trees || []);
    if (!rt.studioCssReady || !list.length || !host?.parentElement) { elementById(UI_AG_CLAUDE_SUBCHAT_SECTION)?.remove(); lastSecSig = ''; return; }
    const sec = elementById(UI_AG_CLAUDE_SUBCHAT_SECTION) || h('section', { id: UI_AG_CLAUDE_SUBCHAT_SECTION, ...OWNED });
    mountBeforeHost?.(sec, elementById(UI_AG_CLAUDE_RECENT_SECTION) || elementById('ag-sb-env-bar') || host, host);
    const collapsed = Boolean(rtState.subchatSectionCollapsed);
    const sig = JSON.stringify([FEAT.i18n, collapsed, activeId, [...expanded], list.map((t) => [t.id, t.title, t.dominantKind, t.dominantSubkind, t.counts, t.children.map((c) => [c.id, c.title, c.track, c.statusKind, c.archived])])]);
    if (sig === lastSecSig) return;
    lastSecSig = sig;
    const hdr = btn('ag-subchat-hdr', { [ATTR_ARIA_EXPANDED]: String(!collapsed), onClick() { rtState.subchatSectionCollapsed = !collapsed; persistUiPrefsToDaemon?.({ uiState: { subchatSectionCollapsed: !collapsed } }); scheduleSidebarSync?.(); } }, h('span', null, L(`主从任务组 (${list.length})`, `Task Trees (${list.length})`)), h('span', { className: 'ag-subchat-chevron' }, '▾'));
    if (collapsed) return setChildren(sec, hdr);
    setChildren(sec, hdr, h('div', { className: 'ag-subchat-list' }, list.map((tree) => {
      const isOpen = expanded.has(tree.id), foldable = (tree.counts.idle || 0) + (tree.counts.unread || 0);
      return h('div', { className: 'ag-subchat-group', 'data-active': String(tree.id === activeId) },
        h('div', { className: 'ag-subchat-parent', 'data-active': String(tree.id === activeId) },
          btn('ag-subchat-toggle', { onClick(e) { stopEvent(e); toggleExpanded(tree.id); } }, isOpen ? '▾' : '▸'),
          btn('ag-subchat-title', { title: tree.title, onClick() { if (!rtState.projectsViewOpen && tree.id === activeId) toggleExpanded(tree.id); else nav(tree.id); } }, tree.title),
          h('span', { className: 'ag-subchat-count' }, `${tree.counts.active}/${tree.counts.total}`),
          renderGlyph(tree.dominantKind, tree.dominantSubkind),
          foldable > 0 && btn('ag-subchat-fold', { title: L('收纳已完成子对话', 'Fold completed sub-chats'), onClick(e) { stopEvent(e); foldCompleted(tree, bindings); } }, L('收纳', 'Fold'))
        ),
        isOpen && h('div', { className: 'ag-subchat-children' }, tree.children.map((c) => renderChildRow(c, activeId, bindings, 'ag-subchat-child'))));
    })));
  }

  const docEvents = eventGroup(() => [[document, 'click', (e) => {
    const pill = nearest(e.target, '.ag-row-subchat-pill');
    if (pill) {
      const cid = readAttr(nearest(pill, '[data-testid="conversation-row-sidebar"][data-cascade-id]'), 'data-cascade-id');
      if (cid) { stopEvent(e); toggleExpanded(cid); }
      return;
    }
    const kebab = nearest(e.target, '[data-testid="conversation-kebab"]');
    if (kebab) {
      const row = nearest(kebab, '[data-testid="conversation-row-sidebar"][data-cascade-id]');
      const cid = readAttr(row, 'data-cascade-id');
      if (!cid || cid.startsWith('rc~')) return;
      const secId = readAttr(nearest(row, '[data-sidebar-row-id]'), 'data-sidebar-section-id'), rect = rectOf(kebab);
      const run = later || ((fn, ms) => setTimeout(fn, ms));
      run(() => {
        if (rtState.disposed) return;
        const nativeMenu = pageElements('[role="menu"]').find((m) => !readAttr(m, ATTR_MAGA_OWN) && m.offsetParent !== null);
        if (!nativeMenu || findOne(nativeMenu, '.ag-native-kebab-subchat')) return;
        appendNode(nativeMenu, btn('ag-native-kebab-subchat', { ...OWNED, role: 'menuitem', onClick(ev) {
          stopEvent(ev);
          try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch {}
          openMenu(rect, { curCid: cid, projectId: summaryGet(lastState, cid)?.trajectoryMetadata?.projectId || (secId && secId !== 'pinned' && secId !== 'standalone' ? secId : '') });
        } }, `⎇ ${L('子对话管理 / 归入主对话…', 'Sub-chats / Link to parent…')}`));
      }, 40);
      return;
    }
    if (e.defaultPrevented || (e.button !== undefined && e.button !== 0) || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || rtState.projectsViewOpen) return;
    if (nearest(e.target, 'button, input, textarea, [contenteditable="true"], .agy-row-actions')) return;
    const row = nearest(e.target, '[data-testid="conversation-row-sidebar"][data-cascade-id]');
    const cid = readAttr(row, 'data-cascade-id');
    if (!cid || !(cached.treeByParent.get(cid)?.counts?.total > 0)) return;
    const isActive = cid === lastActiveCid || readAttr(row, 'data-selected') === 'true'
      || (typeof window !== 'undefined' && window.location?.pathname === `/c/${cid}`);
    if (isActive) { stopEvent(e); toggleExpanded(cid); }
  }, true]]);
  docEvents.start();

  const menuEvents = eventGroup(() => [
    [document, 'mousedown', (e) => { if (!nearest(e.target, `#${UI_AGY_SUBCHAT_MENU}`)) closeMenu(); }, true],
    [document, 'keydown', (e) => { if (e.key === 'Escape') { stopEvent(e); closeMenu(); } }, true],
    [window, 'resize', closeMenu],
  ]);
  function closeMenu() { menuState = null; elementById(UI_AGY_SUBCHAT_MENU)?.remove(); menuEvents.stop(); }
  function renderMenu() {
    const st = menuState;
    if (!st || !document.body) return closeMenu();
    let menu = elementById(UI_AGY_SUBCHAT_MENU);
    if (!menu) { menu = h('div', { id: UI_AGY_SUBCHAT_MENU, role: 'menu', ...OWNED }); appendNode(document.body, menu); }
    const bindings = findSidebarBindings?.(), state = bindings?.store?.getState?.() || lastState;
    const items = [...summaryEntries(state)]
      .filter(([id, s]) => s && !s.annotations?.archived && (!isSidebarVisibleSummary || isSidebarVisibleSummary(id, s, state)) && Boolean(trimText(s.annotations?.title || s.summary)))
      .map(([id, s]) => ({ id, title: trimText(s.annotations?.title || s.summary), projectId: s.trajectoryMetadata?.projectId || '', tags: s.annotations?.tags || [], updatedAt: Number(s.lastModifiedTime?.seconds || s.createdTime?.seconds || 0) }));
    const curCid = st.curCid || st.childItem?.id || '', curSum = summaryGet(state, curCid);
    const curTitle = st.childItem?.title || trimText(curSum?.annotations?.title || curSum?.summary || curCid);
    const curProjId = st.projectId || st.childItem?.projectId || curSum?.trajectoryMetadata?.projectId || '';
    const curItem = { id: curCid, title: curTitle, projectId: curProjId, track: '' };
    if (!st.tab) st.tab = st.mode === 'pick-parent' || (!getTree(curCid) && (getParentId(curCid) || detectSubchatSeriesPrefix(curTitle))) ? 'pick-parent' : 'manage';
    const tabs = h('div', { className: 'ag-subchat-menu-tabs' },
      btn(`ag-subchat-tab${st.tab === 'manage' ? ' is-active' : ''}`, { onClick() { st.tab = 'manage'; renderMenu(); } }, L('作为主对话纳管', 'Manage sub-chats')),
      btn(`ag-subchat-tab${st.tab === 'pick-parent' ? ' is-active' : ''}`, { onClick() { st.tab = 'pick-parent'; renderMenu(); } }, L('归入主对话', 'Link to parent')));
    if (st.tab === 'pick-parent') {
      const curParent = getParentId(curCid), prefix = detectSubchatSeriesPrefix(curTitle);
      const batchItems = prefix ? matchBatchSubchatCandidates(items, { parentCid: '', projectId: curProjId, query: prefix, parentByChild: cached.parentByChild }).filter((it) => !cached.parentByChild.has(it.id)) : [];
      if (st.batchPrefix === undefined) st.batchPrefix = batchItems.length >= 2;
      const batchOn = Boolean(st.batchPrefix && batchItems.length >= 2);
      const batchIds = new Set(batchOn ? batchItems.map((it) => it.id) : []);
      const parents = items.filter((it) => it.id !== curCid && !cached.parentByChild.has(it.id) && !batchIds.has(it.id) && (!curProjId || !it.projectId || it.projectId === curProjId)).slice(0, 12);
      setChildren(menu, tabs,
        curParent && btn('ag-subchat-act-btn', { onClick() { linkChats('', '', [curItem], bindings); closeMenu(); } }, L('解除当前主对话从属', 'Detach from current parent')),
        batchItems.length >= 2 && btn(`ag-subchat-batch-toggle${batchOn ? ' is-on' : ''}`, { onClick() { st.batchPrefix = !batchOn; renderMenu(); } }, `${batchOn ? '☑' : '☐'} ${L(`同时归入同前缀 ${prefix}* (${batchItems.length})`, `Include same prefix ${prefix}* (${batchItems.length})`)}`),
        parents.length ? h('div', { className: 'ag-subchat-menu-list' }, parents.map((p) => btn('ag-subchat-menu-item', { onClick() { linkChats(p.id, p.title, batchOn ? batchItems : [curItem], bindings); closeMenu(); } }, p.title)))
          : h('div', { className: 'ag-subchat-menu-empty' }, L('无可用同项目主对话', 'No eligible parent chats')));
    } else {
      const parentId = st.parentCid || curCid, tree = getTree(parentId), children = tree?.children || [];
      const parentTitle = tree?.title || curTitle || parentId;
      const foldable = children.filter((c) => !c.archived && (c.statusKind === 'idle' || c.statusKind === 'unread')).length;
      const series = detectProjectSeriesGroups(items, { parentCid: parentId, projectId: curProjId || tree?.projectId || '', parentByChild: cached.parentByChild }).slice(0, 3);
      const candBox = h('div', { className: 'ag-subchat-cand-wrap' });
      const syncCands = () => {
        const matches = matchBatchSubchatCandidates(items, { parentCid: parentId, projectId: curProjId || tree?.projectId || '', query: st.query || '', parentByChild: cached.parentByChild });
        setChildren(candBox,
          st.query && matches.length > 0 && btn('ag-subchat-act-btn is-primary', { onClick() { linkChats(parentId, parentTitle, matches, bindings); closeMenu(); } }, L(`纳管全部匹配 (${matches.length})`, `Adopt all matching (${matches.length})`)),
          matches.length > 0 && h('div', { className: 'ag-subchat-menu-list is-cand' }, matches.slice(0, 8).map((m) => btn('ag-subchat-menu-item', { onClick() { linkChats(parentId, parentTitle, [m], bindings); renderMenu(); } }, m.track && h('span', { className: 'ag-subchat-track' }, m.track), h('span', null, stripSubchatTrackTitle(m.title, m.track))))));
      };
      syncCands();
      setChildren(menu, tabs,
        children.length > 0 && h('div', { className: 'ag-subchat-menu-list' }, children.map((c) => h('div', { className: 'ag-subchat-menu-row', 'data-active': String(c.id === curCid) }, btn('ag-subchat-menu-item', { title: c.title, onClick() { nav(c.id); } }, h('span', null, stripSubchatTrackTitle(c.title, c.track))), btn('ag-subchat-detach', { onClick() { linkChats('', '', [c], bindings); renderMenu(); } }, '×')))),
        children.length > 0 && h('div', { className: 'ag-subchat-menu-acts' }, btn('ag-subchat-act-btn', { onClick() { closeMenu(); collectToComposer(parentId, tree); } }, L('一键汇总进展到输入框', 'Collect progress to composer')), foldable > 0 && btn('ag-subchat-act-btn', { onClick() { foldCompleted(tree, bindings); closeMenu(); } }, L(`收纳已完成 (${foldable})`, `Fold completed (${foldable})`))),
        series.length > 0 && h('div', { className: 'ag-subchat-menu-acts' }, series.map((g) => btn('ag-subchat-act-btn is-primary', { onClick() { linkChats(parentId, parentTitle, g.items, bindings); closeMenu(); } }, L(`+ 一键纳管 ${g.prefix}* (${g.count})`, `+ Adopt ${g.prefix}* (${g.count})`)))),
        h('input', { type: 'text', className: 'ag-subchat-search', value: st.query || '', placeholder: L('+ 搜索或点选纳管对话（如 [Pei27-）', '+ Search or pick chats (e.g. [Pei27-)'), onInput(e) { st.query = e.target.value; syncCands(); } }), candBox);
    }
    const r = st.anchorRect || { left: 16, bottom: 48 }, vw = window.innerWidth || 1200, vh = window.innerHeight || 800;
    menu.style.left = `${Math.round(Math.min(Math.max(8, r.left), Math.max(8, vw - 292)))}px`;
    menu.style.top = `${Math.round(Math.min(Math.max(8, (r.bottom || 48) + 6), Math.max(8, vh - 360)))}px`;
    menuEvents.start();
  }

  function openMenu(anchorRect, opts = {}) { menuState = { ...opts, anchorRect, query: '' }; renderMenu(); }
  function dispose() { closeMenu(); docEvents.stop(); clearInlineRows(); elementById(UI_AG_CLAUDE_SUBCHAT_SECTION)?.remove(); lastSecSig = ''; }
  return { buildTrees, getParentId, getTree, linkChats, foldCompleted, collectToComposer, syncNativeRows, syncSidebarSection, openMenu, closeMenu, dispose };
}
