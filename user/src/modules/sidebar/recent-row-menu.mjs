/**
 * Sidebar Conversation Row Context Menu & Inline Rename (`#ag-recent-row-menu`).
 * Extracted verbatim from sidebar-recents.mjs to keep modules well under the 2,000-line ceiling.
 */
import {
  h,
  setChildren,
  renderIcon,
  iconRecentPin,
  iconRecentFolder,
  iconRecentRename,
  iconRecentArchive,
  iconRecentTrash,
  iconRecentCopy,
} from '../../core/dom-svg.mjs';

export function createSidebarRecentRowMenu(rt, deps = {}) {
  const { FEAT, L, state: rtState, frame, hooks } = rt;
  const {
    icons = {},
    findSidebarBindings,
    getSidebarActionsCtx,
    openProjectsView,
    mutateRecentConversationAnnotation,
    deleteRecentConversation,
    syncSidebarEnhancements,
  } = deps;
  const {
    RECENT_PIN_SVG = iconRecentPin,
    RECENT_FOLDER_SVG = iconRecentFolder,
    RECENT_RENAME_SVG = iconRecentRename,
    RECENT_ARCHIVE_SVG = iconRecentArchive,
    RECENT_TRASH_SVG = iconRecentTrash,
    RECENT_COPY_SVG = iconRecentCopy,
  } = icons;

  let recentRenamingId = '';
  let recentMenuState = null;
  let recentMenuDocBound = false;

  function onRecentMenuResize() {
    closeRecentRowMenu();
  }

  function closeRecentRowMenu(onlySource = '') {
    if (onlySource && recentMenuState && recentMenuState.source !== onlySource) return;
    recentMenuState = null;
    const menu = document.getElementById('ag-recent-row-menu');
    if (menu) menu.remove();
    if (recentMenuDocBound) {
      document.removeEventListener('mousedown', onRecentMenuDocDown, true);
      document.removeEventListener('keydown', onRecentMenuDocKey, true);
      window.removeEventListener('resize', onRecentMenuResize);
      recentMenuDocBound = false;
    }
  }

  function onRecentMenuDocDown(ev) {
    const t = ev && ev.target;
    if (t && t.closest && t.closest('#ag-recent-row-menu, [data-ag-recent-menu], [data-ag-sbp-menu]')) return;
    closeRecentRowMenu();
  }

  function onRecentMenuDocKey(ev) {
    if (ev && ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeRecentRowMenu();
    }
  }

  function startRecentInlineRename(id) {
    if (!id) return;
    closeRecentRowMenu();
    recentRenamingId = id;
    rtState.recentLastSig = '';
    syncSidebarEnhancements();
    frame(() => {
      const input = document.querySelector('#ag-claude-recent-section [data-ag-recent-rename-input]');
      if (input) {
        input.focus();
        try {
          input.select();
        } catch {}
      }
    });
  }

  function commitRecentInlineRename(input, commit) {
    if (!input) return;
    const id = input.getAttribute('data-ag-recent-rename-input') || recentRenamingId;
    const orig = input.getAttribute('data-orig-title') || '';
    const nextVal = String(input.value || '').trim();
    recentRenamingId = '';
    rtState.recentLastSig = '';
    if (commit && id && nextVal && nextVal !== orig) {
      mutateRecentConversationAnnotation(id, { title: nextVal }, findSidebarBindings());
    }
    syncSidebarEnhancements();
  }

  async function copyRecentText(text) {
    const str = String(text || '');
    if (!str) return false;
    try {
      if (typeof navigator === 'object' && navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch {}
    try {
      if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.setAttribute('readonly', '');
        ta.setAttribute('data-maga-own', '1');
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
        document.body.appendChild(ta);
        try {
          ta.select();
          return Boolean(document.execCommand('copy'));
        } finally {
          ta.remove();
        }
      }
    } catch {}
    return false;
  }

  function renderRecentRowMenu() {
    const st = recentMenuState;
    if (!st) {
      closeRecentRowMenu();
      return;
    }
    let menu = document.getElementById('ag-recent-row-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'ag-recent-row-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('data-maga-own', '1');
      menu.setAttribute('data-ag-i18n-ignore', '1');
      menu.addEventListener('click', (ev) => {
        const btn = ev.target && ev.target.closest && ev.target.closest('[data-ag-rm-act]');
        if (!btn || !recentMenuState) return;
        ev.preventDefault();
        ev.stopPropagation();
        const act = btn.getAttribute('data-ag-rm-act');
        const cur = recentMenuState;
        const bindings = findSidebarBindings();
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
          if (cur.source === 'sbp' && typeof hooks.startSidebarProjectInlineRename === 'function') {
            closeRecentRowMenu();
            hooks.startSidebarProjectInlineRename(cur.id);
          } else {
            startRecentInlineRename(cur.id);
          }
          return;
        }
        if (act === 'copy-id') {
          const cid = cur.id;
          closeRecentRowMenu();
          copyRecentText(cid).then((ok) => {
            if (ok) hooks.showProjectsFloatingNotice?.(L('已复制对话 ID', 'Conversation ID copied'));
          });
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
      document.body.appendChild(menu);
    }

    const canMutate = Boolean(getSidebarActionsCtx(findSidebarBindings()));
    const doc = menu.ownerDocument || document;
    const mkItem = (act, icon, label, extra = {}) =>
      h(
        'button',
        { doc, type: 'button', className: 'ag-rm-item', 'data-ag-rm-act': act, ...extra },
        renderIcon(icon, doc),
        h('span', { doc, className: 'ag-rm-label' }, label)
      );
    const projNodes =
      st.projectName && st.projectId && FEAT.projects
        ? [
            mkItem('open-project', RECENT_FOLDER_SVG, st.projectName, {
              className: 'ag-rm-item ag-rm-project',
              title: L('打开所属项目', 'Open project'),
            }),
            h('div', { doc, className: 'ag-rm-sep' }),
          ]
        : st.projectName
          ? [
              h(
                'div',
                { doc, className: 'ag-rm-meta' },
                renderIcon(RECENT_FOLDER_SVG, doc),
                h('span', { doc, className: 'ag-rm-label' }, st.projectName)
              ),
              h('div', { doc, className: 'ag-rm-sep' }),
            ]
          : [];
    const delLabel = st.confirmDelete ? L('确认删除？', 'Confirm delete?') : L('删除', 'Delete');
    setChildren(
      menu,
      ...projNodes,
      mkItem('pin', RECENT_PIN_SVG, L('置顶对话', 'Pin'), { disabled: !canMutate }),
      mkItem('rename', RECENT_RENAME_SVG, L('重命名', 'Rename'), { disabled: !canMutate }),
      mkItem('copy-id', RECENT_COPY_SVG, L('复制对话 ID', 'Copy Conversation ID'), { title: st.id }),
      mkItem('archive', RECENT_ARCHIVE_SVG, L('归档', 'Archive'), { disabled: !canMutate }),
      h('div', { doc, className: 'ag-rm-sep' }),
      mkItem('delete', RECENT_TRASH_SVG, delLabel, {
        className: 'ag-rm-item ag-rm-danger',
        'data-confirm': st.confirmDelete ? '1' : '0',
        disabled: !canMutate,
      })
    );

    const menuW = 196;
    const menuH = Math.max(180, menu.offsetHeight || 208);
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const left = Math.min(Math.max(8, st.x), Math.max(8, vw - menuW - 8));
    const top = st.y + menuH > vh - 8 ? Math.max(8, st.y - menuH) : Math.max(8, st.y);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    if (!recentMenuDocBound) {
      document.addEventListener('mousedown', onRecentMenuDocDown, true);
      document.addEventListener('keydown', onRecentMenuDocKey, true);
      window.addEventListener('resize', onRecentMenuResize);
      recentMenuDocBound = true;
    }
  }

  function openRecentRowMenu(item, x, y, source = 'recent') {
    if (!item || !item.id) return;
    if (recentMenuState && recentMenuState.id === item.id) {
      closeRecentRowMenu();
      return;
    }
    recentMenuState = {
      id: item.id,
      title: item.title,
      projectId: item.projectId || '',
      projectName: item.project || '',
      x,
      y,
      confirmDelete: false,
      source: source || 'recent',
    };
    renderRecentRowMenu();
  }

  return {
    getRecentRenamingId: () => recentRenamingId,
    clearRecentRenamingId: () => {
      recentRenamingId = '';
    },
    closeRecentRowMenu,
    openRecentRowMenu,
    startRecentInlineRename,
    commitRecentInlineRename,
    dispose() {
      closeRecentRowMenu();
      recentRenamingId = '';
    },
  };
}
