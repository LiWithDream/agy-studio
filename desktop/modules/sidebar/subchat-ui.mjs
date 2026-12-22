/** Sidebar Task Trees (`#ag-claude-subchat-section`) & Sub-chat manager popover (`#agy-subchat-menu`). */
import {
  appendNode, elementById, eventGroup, h, iconPendingGlyph, nearest, setChildren, stopEvent,
  ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED, ATTR_MAGA_OWN, UI_AG_CLAUDE_RECENT_SECTION, UI_AG_CLAUDE_SUBCHAT_SECTION, UI_AGY_SUBCHAT_MENU,
} from '../../core/dom.mjs';
import { loadJsonSet, saveJson, summariesOf, summaryEntries, summaryGet, trimText } from '../../core/env.mjs';
import { discoverComposerContextFromInputBox, getMainComposerBox } from '../../core/composer-dom.mjs';
import { rpcReady } from '../../core/ui-helpers.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { buildSubchatTags, buildSubchatTrees, matchBatchSubchatCandidates, resolveSubchatParentId } from '../../../studio/shared/subchat-tree.mjs';
import { renderRunningGlyphEl } from '../sidebar-status.mjs';

const EXPANDED_KEY = 'ag_subchat_expanded_v1';
const OWNED = { [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1' };

export function createSubchatUi(rt, deps = {}) {
  const { FEAT, L, state: rtState, persistUiPrefsToDaemon } = rt;
  const { findSidebarBindings, navigateSidebarConversation, mutateRecentConversationAnnotation, scheduleSidebarSync, mountBeforeHost } = deps;
  const expanded = loadJsonSet(EXPANDED_KEY);
  let relations = {}, lastListAt = 0, listInflight = false, lastSecSig = '', lastState = null, menuState = null;
  let cached = { trees: [], parentByChild: new Map(), treeByParent: new Map() };

  const btn = (cls, props, ...children) => h('button', { type: 'button', className: cls, ...props }, ...children);
  const saveExpanded = () => saveJson(EXPANDED_KEY, [...expanded].slice(-64));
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
    lastState = state; refreshRelations(false);
    return (cached = buildSubchatTrees({ summaries: summariesOf(state), relationMap: relations, statuses, activeCid: activeId, projectLabels: bindings?.projectLabels }));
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

  const renderGlyph = (kind, subkind) => kind === 'pending' ? h('span', { className: 'ag-subchat-glyph is-pending' }, iconPendingGlyph(subkind || 'bell'))
    : kind === 'running' ? renderRunningGlyphEl(subkind || 'orbit') : kind === 'unread' ? h('span', { className: 'ag-subchat-dot is-unread' }) : null;

  function syncSidebarSection({ trees, activeId, host, bindings }) {
    if (!rt.studioCssReady || !trees?.length || !host?.parentElement) { elementById(UI_AG_CLAUDE_SUBCHAT_SECTION)?.remove(); lastSecSig = ''; return; }
    const sec = elementById(UI_AG_CLAUDE_SUBCHAT_SECTION) || h('section', { id: UI_AG_CLAUDE_SUBCHAT_SECTION, ...OWNED });
    mountBeforeHost?.(sec, elementById(UI_AG_CLAUDE_RECENT_SECTION) || elementById('ag-sb-env-bar') || host, host);
    const collapsed = Boolean(rtState.subchatSectionCollapsed);
    const sig = JSON.stringify([FEAT.i18n, collapsed, activeId, [...expanded], trees.map((t) => [t.id, t.title, t.dominantKind, t.dominantSubkind, t.counts, t.children.map((c) => [c.id, c.title, c.track, c.statusKind, c.archived])])]);
    if (sig === lastSecSig) return;
    lastSecSig = sig;
    const hdr = btn('ag-subchat-hdr', { [ATTR_ARIA_EXPANDED]: String(!collapsed), onClick() { rtState.subchatSectionCollapsed = !collapsed; persistUiPrefsToDaemon?.({ uiState: { subchatSectionCollapsed: !collapsed } }); scheduleSidebarSync?.(); } }, h('span', null, L(`主从任务组 (${trees.length})`, `Task Trees (${trees.length})`)), h('span', { className: 'ag-subchat-chevron' }, '▾'));
    if (collapsed) return setChildren(sec, hdr);
    setChildren(sec, hdr, h('div', { className: 'ag-subchat-list' }, trees.map((tree) => {
      const isOpen = expanded.has(tree.id), foldable = (tree.counts.idle || 0) + (tree.counts.unread || 0);
      return h('div', { className: 'ag-subchat-group', 'data-active': String(tree.id === activeId) },
        h('div', { className: 'ag-subchat-parent', 'data-active': String(tree.id === activeId) },
          btn('ag-subchat-toggle', { onClick(e) { stopEvent(e); if (isOpen) expanded.delete(tree.id); else expanded.add(tree.id); saveExpanded(); lastSecSig = ''; scheduleSidebarSync?.(); } }, isOpen ? '▾' : '▸'),
          btn('ag-subchat-title', { title: tree.title, onClick() { nav(tree.id); } }, tree.title),
          h('span', { className: 'ag-subchat-count' }, `${tree.counts.active}/${tree.counts.total}`),
          renderGlyph(tree.dominantKind, tree.dominantSubkind),
          foldable > 0 && btn('ag-subchat-fold', { title: L('收纳已完成子对话', 'Fold completed sub-chats'), onClick(e) { stopEvent(e); foldCompleted(tree, bindings); } }, L('收纳', 'Fold'))
        ),
        isOpen && h('div', { className: 'ag-subchat-children' }, tree.children.map((c) =>
          h('div', { className: 'ag-subchat-child', 'data-active': String(c.id === activeId), 'data-archived': c.archived ? '1' : '0' },
            btn('ag-subchat-child-main', { title: c.title, onClick() { nav(c.id); } }, c.track && h('span', { className: 'ag-subchat-track' }, c.track), h('span', { className: 'ag-subchat-child-title' }, c.title)),
            c.archived ? h('span', { className: 'ag-subchat-archived-tag' }, L('已收纳', 'Folded')) : renderGlyph(c.statusKind, c.status?.subkind),
            btn('ag-subchat-detach', { title: L('解除从属', 'Detach'), onClick(e) { stopEvent(e); linkChats('', '', [c], bindings); } }, '×')
          )
        ))
      );
    })));
  }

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
    const items = [...summaryEntries(state)].filter(([, s]) => s && !s.annotations?.archived).map(([id, s]) => ({ id, title: String(s.annotations?.title || s.summary || id).trim(), projectId: s.trajectoryMetadata?.projectId || '', tags: s.annotations?.tags || [], updatedAt: Number(s.lastModifiedTime?.seconds || s.createdTime?.seconds || 0) }));
    if (st.mode === 'pick-parent') {
      const child = st.childItem || {};
      const parents = items.filter((it) => it.id !== child.id && !cached.parentByChild.has(it.id) && (!child.projectId || !it.projectId || it.projectId === child.projectId)).slice(0, 12);
      setChildren(menu, h('div', { className: 'ag-subchat-menu-hdr' }, L('归入主对话', 'Link to parent chat')),
        parents.length ? h('div', { className: 'ag-subchat-menu-list' }, parents.map((p) => btn('ag-subchat-menu-item', { onClick() { linkChats(p.id, p.title, [child], bindings); closeMenu(); } }, p.title)))
          : h('div', { className: 'ag-subchat-menu-empty' }, L('无可用同项目主对话', 'No eligible parent chats')));
    } else {
      const parentId = st.parentCid || st.curCid, tree = getTree(parentId), children = tree?.children || [];
      const parentTitle = tree?.title || summaryGet(state, parentId)?.annotations?.title || parentId;
      const foldable = children.filter((c) => !c.archived && (c.statusKind === 'idle' || c.statusKind === 'unread')).length;
      const candBox = h('div', { className: 'ag-subchat-cand-wrap' });
      const syncCands = () => {
        const matches = matchBatchSubchatCandidates(items, { parentCid: parentId, projectId: st.projectId || tree?.projectId || '', query: st.query || '', parentByChild: cached.parentByChild });
        setChildren(candBox,
          st.query && matches.length > 0 && btn('ag-subchat-act-btn is-primary', { onClick() { linkChats(parentId, parentTitle, matches, bindings); closeMenu(); } }, L(`纳管全部匹配 (${matches.length})`, `Adopt all matching (${matches.length})`)),
          matches.length > 0 && h('div', { className: 'ag-subchat-menu-list is-cand' }, matches.slice(0, 8).map((m) => btn('ag-subchat-menu-item', { onClick() { linkChats(parentId, parentTitle, [m], bindings); renderMenu(); } }, m.track && h('span', { className: 'ag-subchat-track' }, m.track), h('span', null, m.title)))));
      };
      syncCands();
      setChildren(menu, h('div', { className: 'ag-subchat-menu-hdr' }, L(`子对话管理 (${children.length})`, `Sub-chats (${children.length})`)),
        children.length > 0 && h('div', { className: 'ag-subchat-menu-list' }, children.map((c) => h('div', { className: 'ag-subchat-menu-row', 'data-active': String(c.id === st.curCid) }, btn('ag-subchat-menu-item', { onClick() { nav(c.id); } }, c.track && h('span', { className: 'ag-subchat-track' }, c.track), h('span', null, c.title)), btn('ag-subchat-detach', { onClick() { linkChats('', '', [c], bindings); renderMenu(); } }, '×')))),
        children.length > 0 && h('div', { className: 'ag-subchat-menu-acts' }, btn('ag-subchat-act-btn', { onClick() { closeMenu(); collectToComposer(parentId, tree); } }, L('一键汇总进展到输入框', 'Collect progress to composer')), foldable > 0 && btn('ag-subchat-act-btn', { onClick() { foldCompleted(tree, bindings); closeMenu(); } }, L(`收纳已完成 (${foldable})`, `Fold completed (${foldable})`))),
        h('input', { type: 'text', className: 'ag-subchat-search', value: st.query || '', placeholder: L('+ 纳管现有对话（如 [Pei27-）', '+ Adopt chats (e.g. [Pei27-)'), onInput(e) { st.query = e.target.value; syncCands(); } }), candBox);
    }
    const r = st.anchorRect || { left: 16, bottom: 48 }, vw = window.innerWidth || 1200;
    menu.style.left = `${Math.round(Math.min(Math.max(8, r.left), Math.max(8, vw - 288)))}px`;
    menu.style.top = `${Math.round(Math.max(8, (r.bottom || 48) + 6))}px`;
    menuEvents.start();
  }

  function openMenu(anchorRect, opts = {}) { menuState = { ...opts, anchorRect, query: '' }; renderMenu(); }
  function dispose() { closeMenu(); elementById(UI_AG_CLAUDE_SUBCHAT_SECTION)?.remove(); lastSecSig = ''; }
  return { buildTrees, getParentId, getTree, linkChats, foldCompleted, collectToComposer, syncSidebarSection, openMenu, closeMenu, dispose };
}
