/**
 * Sidebar Conversation Row Context Menu & Inline Rename (`#ag-recent-row-menu`).
 * Extracted verbatim from sidebar-recents.mjs to keep modules well under the 2,000-line ceiling.
 */
import { asText, hasDocument, isCallable, trimText } from '../../core/env.mjs';
import {
  appendNode, bindEvent, elementById, nearest, newElement, pageElement, readAttr, stopEvent, unbindEvent, writeAttr,
  classDiv, classSpan, ATTR_AG_I18N_IGNORE, ATTR_MAGA_OWN, ATTR_ORIG_TITLE, UI_AG_RECENT_ROW_MENU, h, setChildren,
  renderIcon, iconRecentPin, iconRecentFolder, iconRecentRename, iconRecentArchive, iconRecentTrash, iconRecentCopy,
} from '../../core/dom.mjs';

export function createSidebarRecentRowMenu(rt, deps = {}) {
  const { FEAT, L, state: rtState, frame } = rt;
  const {
    icons = {}, findSidebarBindings, getSidebarActionsCtx, openProjectsView, mutateRecentConversationAnnotation,
    deleteRecentConversation, syncSidebarEnhancements, subchatUi,
  } = deps;
  const {
    RECENT_PIN_SVG = iconRecentPin, RECENT_FOLDER_SVG = iconRecentFolder, RECENT_RENAME_SVG = iconRecentRename,
    RECENT_ARCHIVE_SVG = iconRecentArchive, RECENT_TRASH_SVG = iconRecentTrash, RECENT_COPY_SVG = iconRecentCopy,
  } = icons;
  let recentRenamingId = '', recentMenuState = null, recentMenuDocBound = false;

  function onRecentMenuResize() { closeRecentRowMenu(); }

  function closeRecentRowMenu(onlySource = '') {
    if (onlySource && recentMenuState && recentMenuState.source !== onlySource) return;
    recentMenuState = null;
    const menu = elementById(UI_AG_RECENT_ROW_MENU);
    if (menu) menu.remove();
    if (recentMenuDocBound) {
      unbindEvent(document, 'mousedown', onRecentMenuDocDown, true);
      unbindEvent(document, 'keydown', onRecentMenuDocKey, true);
      unbindEvent(window, 'resize', onRecentMenuResize);
      recentMenuDocBound = false;
    }
  }

  function onRecentMenuDocDown(ev) {
    const t = ev && ev.target;
    if (nearest(t, '#ag-recent-row-menu, [data-ag-recent-menu]')) return;
    closeRecentRowMenu();
  }

  function onRecentMenuDocKey(ev) { if (ev && ev.key === 'Escape') { stopEvent(ev); closeRecentRowMenu(); } }

  function startRecentInlineRename(id) {
    if (!id) return;
    closeRecentRowMenu();
    recentRenamingId = id;
    rtState.recentLastSig = '';
    syncSidebarEnhancements();
    frame(() => {
      const input = pageElement('#ag-claude-recent-section [data-ag-recent-rename-input]');
      if (input) { input.focus(); try { input.select(); } catch {} }
    });
  }

  function commitRecentInlineRename(input, commit) {
    if (!input) return;
    const id = readAttr(input, 'data-ag-recent-rename-input') || recentRenamingId;
    const orig = readAttr(input, ATTR_ORIG_TITLE) || '', nextVal = trimText(input.value);
    recentRenamingId = '';
    rtState.recentLastSig = '';
    if (commit && id && nextVal && nextVal !== orig) {
      mutateRecentConversationAnnotation(id, { title: nextVal }, findSidebarBindings());
    }
    syncSidebarEnhancements();
  }

  async function copyRecentText(text) {
    const str = asText(text);
    if (!str) return false;
    try {
      if (typeof navigator === 'object' && navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch {}
    try {
      if (hasDocument() && document.body && isCallable(document.execCommand)) {
        const ta = newElement('textarea');
        ta.value = str;
        writeAttr(ta, 'readonly', '');
        writeAttr(ta, ATTR_MAGA_OWN, '1');
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
        appendNode(document.body, ta);
        try { ta.select(); return Boolean(document.execCommand('copy')); } finally { ta.remove(); }
      }
    } catch {}
    return false;
  }

  function renderRecentRowMenu() {
    const st = recentMenuState;
    if (!st) { closeRecentRowMenu(); return; }
    let menu = elementById(UI_AG_RECENT_ROW_MENU);
    if (!menu) {
      menu = newElement('div', { id: UI_AG_RECENT_ROW_MENU, 'role': 'menu', [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1' });
      bindEvent(menu, 'click', (ev) => {
        const btn = nearest(ev.target, '[data-ag-rm-act]');
        if (!btn || !recentMenuState) return;
        stopEvent(ev);
        const act = readAttr(btn, 'data-ag-rm-act'), cur = recentMenuState, bindings = findSidebarBindings();
        if (act === 'open-project' && cur.projectId) {
          closeRecentRowMenu();
          if (FEAT.projects) openProjectsView(cur.projectId);
          return;
        }
        if (act === 'pin') {
          closeRecentRowMenu();
          mutateRecentConversationAnnotation(cur.id, { pinned: true }, bindings);
          return;
        }
        if (act === 'rename') {
          startRecentInlineRename(cur.id);
          return;
        }
        if (act === 'copy-id') {
          const cid = cur.id;
          closeRecentRowMenu();
          copyRecentText(cid).then((ok) => {
            if (ok) rt.projects?.showProjectsFloatingNotice?.(L('已复制对话 ID', 'Conversation ID copied'));
          });
          return;
        }
        if (act === 'subchat-detach' || act === 'subchat-link') {
          const rect = { left: cur.x, bottom: cur.y };
          closeRecentRowMenu();
          if (act === 'subchat-detach') subchatUi?.linkChats?.('', '', [{ id: cur.id, title: cur.title, projectId: cur.projectId }], bindings);
          else subchatUi?.openMenu?.(rect, { mode: 'pick-parent', childItem: cur });
          return;
        }
        if (act === 'archive') {
          closeRecentRowMenu();
          mutateRecentConversationAnnotation(cur.id, { archived: true }, bindings);
          return;
        }
        if (act === 'delete') {
          if (!cur.confirmDelete) {
            cur.confirmDelete = true;
            renderRecentRowMenu();
            return;
          }
          closeRecentRowMenu();
          deleteRecentConversation(cur.id, bindings);
        }
      });
      appendNode(document.body, menu);
    }
    const canMutate = Boolean(getSidebarActionsCtx(findSidebarBindings()));
    const doc = menu.ownerDocument || document;
    const mkItem = (act, icon, label, extra = {}) =>
      h(
        'button',
        { doc, type: 'button', className: 'ag-rm-item', 'data-ag-rm-act': act, ...extra },
        renderIcon(icon, doc), classSpan(h, 'ag-rm-label', doc, label)
      );
    const projNodes =
      st.projectName && st.projectId && FEAT.projects
        ? [
            mkItem('open-project', RECENT_FOLDER_SVG, st.projectName, {
              className: 'ag-rm-item ag-rm-project', title: L('打开所属项目', 'Open project'),
            }),
            classDiv(h, 'ag-rm-sep', doc),
          ]
        : st.projectName
          ? [
              classDiv(h, 'ag-rm-meta', doc, renderIcon(RECENT_FOLDER_SVG, doc),
                classSpan(h, 'ag-rm-label', doc, st.projectName)
              ),
              classDiv(h, 'ag-rm-sep', doc),
            ]
          : [];
    const subchatParentId = subchatUi?.getParentId?.(st.id) || '';
    const delLabel = st.confirmDelete ? L('确认删除？', 'Confirm delete?') : L('删除', 'Delete');
    setChildren(
      menu,
      ...projNodes,
      mkItem('pin', RECENT_PIN_SVG, L('置顶对话', 'Pin'), { disabled: !canMutate }),
      mkItem('rename', RECENT_RENAME_SVG, L('重命名', 'Rename'), { disabled: !canMutate }),
      mkItem('copy-id', RECENT_COPY_SVG, L('复制对话 ID', 'Copy Conversation ID'), { title: st.id }),
      subchatUi && (subchatParentId
        ? mkItem('subchat-detach', '⎇', L('解除子对话从属', 'Detach from parent'), { disabled: !canMutate })
        : mkItem('subchat-link', '⎇', L('归入主对话…', 'Link to parent…'), { disabled: !canMutate })),
      mkItem('archive', RECENT_ARCHIVE_SVG, L('归档', 'Archive'), { disabled: !canMutate }),
      classDiv(h, 'ag-rm-sep', doc),
      mkItem('delete', RECENT_TRASH_SVG, delLabel, {
        className: 'ag-rm-item ag-rm-danger', 'data-confirm': st.confirmDelete ? '1' : '0', disabled: !canMutate,
      })
    );
    const menuW = 196, menuH = Math.max(180, menu.offsetHeight || 208), vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const left = Math.min(Math.max(8, st.x), Math.max(8, vw - menuW - 8));
    const top = st.y + menuH > vh - 8 ? Math.max(8, st.y - menuH) : Math.max(8, st.y);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    if (!recentMenuDocBound) {
      bindEvent(document, 'mousedown', onRecentMenuDocDown, true);
      bindEvent(document, 'keydown', onRecentMenuDocKey, true);
      bindEvent(window, 'resize', onRecentMenuResize);
      recentMenuDocBound = true;
    }
  }

  function openRecentRowMenu(item, x, y, source = 'recent') {
    if (!item || !item.id) return;
    if (recentMenuState && recentMenuState.id === item.id) { closeRecentRowMenu(); return; }
    recentMenuState = {
      id: item.id, title: item.title, projectId: item.projectId || '', projectName: item.project || '', x, y,
      confirmDelete: false, source: source || 'recent',
    };
    renderRecentRowMenu();
  }

  return {
    getRecentRenamingId: () => recentRenamingId, clearRecentRenamingId: () => { recentRenamingId = ''; },
    closeRecentRowMenu, openRecentRowMenu, startRecentInlineRename, commitRecentInlineRename,
    dispose() {
      closeRecentRowMenu();
      recentRenamingId = '';
    },
  };
}
