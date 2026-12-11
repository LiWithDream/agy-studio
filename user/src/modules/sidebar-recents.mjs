/**
 * Sidebar Enhancements: Collapsed project folder status badges, top Recents section,
 * pinned drag-to-composer, and native sidebar Projects hiding.
 */
import {
  classifyRunningSubkind,
  createBgTaskStatusClient,
  formatRunningBreakdownTooltip,
  formatRunningPillText,
  formatRunningStatusTooltip,
  pickDominantRunningSubkind,
  renderRunningGlyphEl,
  renderRunningGlyphHtml,
} from './sidebar-status.mjs';
import {
  attachConversationDragTransfer as attachConversationDragTransferRaw,
  attachFileDragTransfer,
  buildCiderConversationPayload as buildCiderConversationPayloadRaw,
  buildCiderFilePayload,
  extractDroppedContextMentions,
  hasDroppedContextPayload,
} from './sidebar-dnd.mjs';
import { createSidebarRecentRowMenu } from './sidebar/recent-row-menu.mjs';
import { createSidebarHideNativeProjects } from './sidebar/hide-native-projects.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { createDomKit } from '../../../studio/shared/dom-kit.mjs';
import {
  setChildren,
  iconPlus16,
  iconRecentPin,
  iconRecentMore,
  iconRecentFolder,
  iconRecentRename,
  iconRecentArchive,
  iconRecentTrash,
  iconRecentCopy,
  iconPendingGlyph,
} from '../core/dom-svg.mjs';

export function createSidebarRecentsModule(rt) {
  const { FEAT, L, CFG_UI_STATE, trustLocalOverrides, docRoot, state: rtState, frame, later, persistUiPrefsToDaemon, hooks } = rt;
  const activeReactFiber = (...args) => hooks.activeReactFiber?.(...args);
  const getActiveCascadeId = (...args) => hooks.getActiveCascadeId?.(...args) || '';
  const appendDroppedMentionsToPdComposer = (...args) => hooks.appendDroppedMentionsToPdComposer?.(...args);
  const openProjectsView = (...args) => hooks.openProjectsView?.(...args);
  const closeProjectsView = (...args) => hooks.closeProjectsView?.(...args);

  /* ==========================================================================
   * 8. Sidebar Enhancements: Collapsed Project Status Badges + Top Recents
   *    - Purely reads in-memory Redux `trajectorySummaries` (0 network calls).
   *    - Badges automatically fade on hover to yield to native `+ / ⋯` actions.
   *    - Top `最近对话` sorts `pending > running > recent` with 0ms router switch.
   * ========================================================================== */
  const SIDEBAR_IGNORED_TYPES = new Set([21, 22, 23]);
  const RECENT_PIN_SVG = iconRecentPin;
  const RECENT_MORE_SVG = iconRecentMore;
  const RECENT_FOLDER_SVG = iconRecentFolder;
  const RECENT_RENAME_SVG = iconRecentRename;
  const RECENT_ARCHIVE_SVG = iconRecentArchive;
  const RECENT_TRASH_SVG = iconRecentTrash;
  const RECENT_COPY_SVG = iconRecentCopy;

  rtState.sidebarStoreRef = null;
  let sidebarStoreUnsub = null;
  let sidebarSyncTimer = 0;
  let cachedSidebarActionsCtx = null;
  let recentExpanded = false;
  let recentPageLimit = 50;
  rtState.recentLastSig = '';
  let recentItemsById = new Map();
  let recentLastDragEndTs = 0;
  let lastRecentActiveId = '';

  const recentRowMenu = createSidebarRecentRowMenu(rt, {
    icons: {
      RECENT_PIN_SVG,
      RECENT_FOLDER_SVG,
      RECENT_RENAME_SVG,
      RECENT_ARCHIVE_SVG,
      RECENT_TRASH_SVG,
      RECENT_COPY_SVG,
    },
    findSidebarBindings,
    getSidebarActionsCtx,
    openProjectsView,
    mutateRecentConversationAnnotation,
    deleteRecentConversation,
    syncSidebarEnhancements,
  });
  const {
    getRecentRenamingId,
    clearRecentRenamingId,
    closeRecentRowMenu,
    openRecentRowMenu,
    commitRecentInlineRename,
  } = recentRowMenu;

  const hideNativeProjects = createSidebarHideNativeProjects(rt, {
    findSidebarBindings,
    getSidebarListHost,
    getActiveCascadeId,
    syncRecentSection,
  });
  const {
    isNativeProjectsHidden,
    scheduleSidebarHideSync,
    syncSidebarHideNativeProjects,
    clearSidebarHideNativeProjects,
    syncPinnedSidebarRowTooltips,
    clearPinnedSidebarRowTooltips,
    clearPinnedMeasureRetry,
  } = hideNativeProjects;

  const bgStatusClient = createBgTaskStatusClient({
    onUpdated: () => {
      if (rtState.disposed) return;
      rtState.recentLastSig = '';
      scheduleSidebarSync();
      hooks.refreshProjectsViewIfOpen?.();
    },
    callRpc: (action, payload, timeoutMs) =>
      desktopRpc.isAvailable()
        ? desktopRpc.call(action, payload, { timeoutMs })
        : Promise.resolve(null),
  });

  /* ---- v2.34+ Conversation & File Drag-to-Composer (`application/context-scope-item-cider`) ---- */
  const buildCiderConversationPayload = (id, title) =>
    buildCiderConversationPayloadRaw(id, title, L('对话', 'Conversation'));
  const attachConversationDragTransfer = (dt, id, title) =>
    attachConversationDragTransferRaw(dt, id, title, L('对话', 'Conversation'));
  void buildCiderConversationPayload;
  void buildCiderFilePayload;

  /* Bridge native pointer-dragged Pinned Sidebar rows (`[data-testid="conversation-row-sidebar"]`) into composers */
  let pinnedDragState = null;
  let pinnedDragOverCid = null;
  let pinnedDragGhostEl = null;
  function getLayoutReduxStore() {
    const bindings = findSidebarBindings();
    if (bindings && bindings.store && typeof bindings.store.dispatch === 'function') {
      return bindings.store;
    }
    return null;
  }
  function setPinnedChatDragOverTarget(nextCid) {
    const normalized = nextCid || null;
    if (pinnedDragOverCid === normalized) return;
    pinnedDragOverCid = normalized;
    const store = getLayoutReduxStore();
    if (store) {
      try {
        store.dispatch({ type: 'layout/setDragOverChatCascadeId', payload: normalized });
        if (normalized) {
          store.dispatch({ type: 'layout/setPendingSplitDrop', payload: null });
        }
      } catch {}
    }
  }
  function removePinnedDragGhost() {
    if (pinnedDragGhostEl) {
      try {
        pinnedDragGhostEl.remove();
      } catch {}
      pinnedDragGhostEl = null;
    }
    if (docRoot) docRoot.removeAttribute('data-ag-pinned-ghost-active');
  }
  function updatePinnedDragGhost(st, x, y) {
    if (!st || x <= st.sidebarRight - 8 || !document.body) {
      removePinnedDragGhost();
      return;
    }
    if (!pinnedDragGhostEl) {
      const ghost = document.createElement('div');
      ghost.id = 'ag-pinned-drag-ghost';
      ghost.className = 'ag-pinned-drag-ghost';
      ghost.setAttribute('aria-hidden', 'true');
      ghost.setAttribute('data-ag-i18n-ignore', '1');
      const doc = ghost.ownerDocument || document;
      const { h: kh } = createDomKit(doc);
      setChildren(
        ghost,
        kh('span', { className: 'ag-pinned-drag-ghost-title' }, st.title),
        kh('span', { className: 'ag-pinned-drag-ghost-pin' }, iconRecentPin(doc))
      );
      document.body.appendChild(ghost);
      pinnedDragGhostEl = ghost;
    }
    if (docRoot) docRoot.setAttribute('data-ag-pinned-ghost-active', 'true');
    pinnedDragGhostEl.style.width = `${st.rowWidth}px`;
    pinnedDragGhostEl.style.transform = `translate3d(${Math.round(x - st.grabOffsetX)}px, ${Math.round(y - st.grabOffsetY)}px, 0)`;
  }
  function clearPinnedDropZoneHighlightOnly() {
    if (docRoot) docRoot.removeAttribute('data-ag-pinned-chat-drop');
    setPinnedChatDragOverTarget(null);
    document
      .querySelectorAll('#antigravity\\.agentSidePanelInputBox[data-ag-convo-drop], [data-ag-pd-composer-box][data-drag="convo"]')
      .forEach((el) => {
        el.removeAttribute('data-ag-convo-drop');
        if (el.getAttribute('data-drag') === 'convo') el.removeAttribute('data-drag');
      });
  }
  function clearPinnedComposerDropHighlights() {
    clearPinnedDropZoneHighlightOnly();
    removePinnedDragGhost();
  }
  function findComposerUnderPoint(x, y) {
    const pdView = document.querySelector('#ag-claude-projects-view:not([hidden])');
    if (pdView) {
      const pdBox = pdView.querySelector('[data-ag-pd-composer-box]');
      if (pdBox) {
        const pdLeft = pdBox.closest('.ag-pd-left') || pdBox;
        const r = pdLeft.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          return { kind: 'project', el: pdBox };
        }
      }
    }
    const views = document.querySelectorAll('[data-testid="conversation-view"]');
    for (const view of views) {
      const r = view.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        const box = view.querySelector('[id="antigravity.agentSidePanelInputBox"]');
        const boxRect = box ? box.getBoundingClientRect() : null;
        const inBox = Boolean(
          boxRect && boxRect.width > 0 && boxRect.height > 0 && x >= boxRect.left && x <= boxRect.right && y >= boxRect.top && y <= boxRect.bottom
        );
        /* Leave left/right edge bands (~14%, capped at 96px) outside the composer free for official split-pane drag */
        const splitEdge = Math.min(96, r.width * 0.14);
        if (!inBox && r.width >= 360 && (x - r.left < splitEdge || r.right - x < splitEdge)) {
          return null;
        }
        return { kind: 'native', el: box || view, viewEl: view, targetCid: view.getAttribute('data-cascade-id') || '' };
      }
    }
    const nativeBoxes = document.querySelectorAll('[id="antigravity.agentSidePanelInputBox"]');
    for (const box of nativeBoxes) {
      const r = box.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        const viewEl = box.closest('[data-testid="conversation-view"]');
        return { kind: 'native', el: box, viewEl, targetCid: (viewEl && viewEl.getAttribute('data-cascade-id')) || '' };
      }
    }
    return null;
  }
  let dispatchingSyntheticPointerCancel = false;
  function cancelNativeDndSilently() {
    /* Cancel dnd-kit PointerSensor via synthetic pointercancel instead of Escape (which can stop live generation) */
    dispatchingSyntheticPointerCancel = true;
    try {
      const cancelEv =
        typeof PointerEvent === 'function'
          ? new PointerEvent('pointercancel', { bubbles: true, cancelable: false })
          : new Event('pointercancel', { bubbles: true });
      window.dispatchEvent(cancelEv);
    } catch {}
    dispatchingSyntheticPointerCancel = false;
  }
  const onPinnedRowPointerDown = (ev) => {
    if (rtState.disposed || ev.button !== 0 || ev.altKey) return;
    if (
      ev.target &&
      ev.target.closest &&
      ev.target.closest('button, input, textarea, [contenteditable="true"], .agy-row-actions')
    ) {
      return;
    }
    const row = ev.target && ev.target.closest && ev.target.closest('[data-testid="conversation-row-sidebar"][data-cascade-id]');
    if (!row) return;
    /* Only intercept Pinned rows (native unpinned rows keep native split-drag unless unified Recents replaces them) */
    const isPinnedRow =
      row.getAttribute('data-pinned') === 'true' ||
      Boolean(row.closest && row.closest('[data-ag-sb-unified="pinned"]'));
    if (!isPinnedRow) return;
    const cid = row.getAttribute('data-cascade-id');
    if (!cid) return;
    const a = row.querySelector('a[href]');
    const span = row.querySelector('.flex-col > span');
    const title =
      (span && span.textContent && span.textContent.trim()) ||
      (a && a.getAttribute('aria-label')) ||
      cid.slice(0, 8);
    const rowRect = row.getBoundingClientRect();
    const sbEl = row.closest('.bg-sidebar');
    const sbRect = sbEl ? sbEl.getBoundingClientRect() : null;
    pinnedDragState = {
      id: cid,
      title,
      startX: ev.clientX,
      startY: ev.clientY,
      active: false,
      grabOffsetX: rowRect.width > 0 ? Math.max(12, Math.min(rowRect.width - 12, ev.clientX - rowRect.left)) : 48,
      grabOffsetY: rowRect.height > 0 ? Math.max(8, Math.min(rowRect.height - 8, ev.clientY - rowRect.top)) : 16,
      rowWidth: rowRect.width > 0 ? Math.max(168, Math.min(248, Math.round(rowRect.width))) : 216,
      sidebarRight: sbRect && sbRect.width > 0 ? sbRect.right : rowRect.right || 256
    };
    bindPinnedDragWindowListeners();
  };
  const onPinnedRowPointerMove = (ev) => {
    if (!pinnedDragState || rtState.disposed) return;
    if (ev.altKey) {
      clearPinnedComposerDropHighlights();
      return;
    }
    const dx = ev.clientX - pinnedDragState.startX;
    const dy = ev.clientY - pinnedDragState.startY;
    if (!pinnedDragState.active && dx * dx + dy * dy < 49) return;
    pinnedDragState.active = true;
    updatePinnedDragGhost(pinnedDragState, ev.clientX, ev.clientY);
    const hit = findComposerUnderPoint(ev.clientX, ev.clientY);
    if (!hit) {
      clearPinnedDropZoneHighlightOnly();
      return;
    }
    if (hit.kind === 'project') {
      if (docRoot) docRoot.setAttribute('data-ag-pinned-chat-drop', 'true');
      setPinnedChatDragOverTarget(null);
      hit.el.setAttribute('data-drag', 'convo');
    } else if (hit.kind === 'native') {
      const targetCid = hit.targetCid || '';
      if (targetCid && targetCid === pinnedDragState.id) {
        clearPinnedDropZoneHighlightOnly();
        return;
      }
      if (docRoot) docRoot.setAttribute('data-ag-pinned-chat-drop', 'true');
      if (targetCid) {
        setPinnedChatDragOverTarget(targetCid);
        const store = getLayoutReduxStore();
        if (store) {
          frame(() => {
            if (pinnedDragState && pinnedDragOverCid === targetCid) {
              try {
                if (store.getState && store.getState().layout && store.getState().layout.pendingSplitDrop) {
                  store.dispatch({ type: 'layout/setPendingSplitDrop', payload: null });
                }
              } catch {}
            }
          });
        }
      } else {
        setPinnedChatDragOverTarget(null);
        hit.el.setAttribute('data-ag-convo-drop', 'true');
      }
    }
  };
  const onPinnedRowPointerUp = (ev) => {
    if (!pinnedDragState) return;
    const st = pinnedDragState;
    pinnedDragState = null;
    unbindPinnedDragWindowListeners();
    clearPinnedComposerDropHighlights();
    if (!st.active || rtState.disposed || ev.altKey) return;
    const hit = findComposerUnderPoint(ev.clientX, ev.clientY);
    if (!hit) return;
    if (hit.kind === 'project') {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      cancelNativeDndSilently();
      const projView = document.getElementById('ag-claude-projects-view');
      const projId = projView && projView.getAttribute('data-ag-pd-proj-id');
      const compInput = hit.el.querySelector('#ag-pd-composer-input');
      if (projId && compInput) {
        appendDroppedMentionsToPdComposer({ id: projId }, compInput, [
          {
            kind: 'conversation',
            label: st.title,
            scopeItem: {
              $typeName: 'exa.codeium_common_pb.ContextScopeItem',
              scopeItem: {
                case: 'conversation',
                value: {
                  $typeName: 'exa.codeium_common_pb.ConversationScopeItem',
                  id: st.id,
                  title: st.title,
                  source: ''
                }
              }
            }
          }
        ]);
      }
      return;
    }
    if (hit.kind === 'native') {
      const targetCid = hit.targetCid || '';
      if (targetCid && targetCid === st.id) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      cancelNativeDndSilently();
      const store = getLayoutReduxStore();
      if (targetCid && store) {
        store.dispatch({ type: 'layout/setPendingSplitDrop', payload: null });
        store.dispatch({
          type: 'layout/setPendingChatDrop',
          payload: {
            cascadeId: targetCid,
            payload: { type: 'conversation', conversationId: st.id, title: st.title }
          }
        });
        return;
      }
      try {
        if (typeof DataTransfer === 'function' && typeof DragEvent === 'function') {
          const dt = new DataTransfer();
          attachConversationDragTransfer(dt, st.id, st.title);
          hit.el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
      } catch {}
    }
  };
  const onPinnedRowPointerCancel = () => {
    if (dispatchingSyntheticPointerCancel) return;
    pinnedDragState = null;
    unbindPinnedDragWindowListeners();
    clearPinnedComposerDropHighlights();
  };
  let pinnedDragWinBound = false;
  const bindPinnedDragWindowListeners = () => {
    if (pinnedDragWinBound || typeof window === 'undefined') return;
    pinnedDragWinBound = true;
    window.addEventListener('pointermove', onPinnedRowPointerMove, true);
    window.addEventListener('pointerup', onPinnedRowPointerUp, true);
    window.addEventListener('pointercancel', onPinnedRowPointerCancel, true);
  };
  const unbindPinnedDragWindowListeners = () => {
    if (!pinnedDragWinBound || typeof window === 'undefined') return;
    pinnedDragWinBound = false;
    window.removeEventListener('pointermove', onPinnedRowPointerMove, true);
    window.removeEventListener('pointerup', onPinnedRowPointerUp, true);
    window.removeEventListener('pointercancel', onPinnedRowPointerCancel, true);
  };
  document.addEventListener('pointerdown', onPinnedRowPointerDown, true);
  rtState.recentCollapsed = (() => {
    try {
      if (trustLocalOverrides && typeof localStorage === 'object' && localStorage) {
        const v = localStorage.getItem('ag_claude_ux_recent_collapsed');
        if (v === '1' || v === '0') return v === '1';
      }
    } catch {}
    return Boolean(CFG_UI_STATE.recentCollapsed);
  })();
  rtState.unifiedRecentCollapsed = (() => {
    try {
      if (trustLocalOverrides && typeof localStorage === 'object' && localStorage) {
        const v = localStorage.getItem('ag_claude_ux_unified_recents_collapsed');
        if (v === '1' || v === '0') return v === '1';
      }
    } catch {}
    return Boolean(CFG_UI_STATE.unifiedRecentCollapsed);
  })();

  function protoSeconds(ts) {
    if (!ts) return 0;
    if (typeof ts === 'number') return ts;
    if (ts.seconds !== undefined && ts.seconds !== null) return Number(ts.seconds) || 0;
    return 0;
  }

  function pendingSubkindOf(waitingStep) {
    const tool = String((waitingStep && waitingStep.metadata && waitingStep.metadata.toolCall && waitingStep.metadata.toolCall.name) || '')
      .split(':')
      .pop();
    if (tool === 'ask_permission') {
      try {
        const args = JSON.parse((waitingStep.metadata && waitingStep.metadata.toolCall && waitingStep.metadata.toolCall.argumentsJson) || '{}');
        if (args.command || args.CommandLine) return 'terminal';
        if (args.read_file || args.write_file || args.Path || args.AbsolutePath || args.TargetFile) return 'lock';
      } catch {}
      return 'lock';
    }
    if (/run_command|command/i.test(tool)) return 'terminal';
    return 'bell';
  }

  function hasIndexKey(idxCol, id) {
    if (!idxCol || !id) return false;
    if (typeof idxCol.has === 'function') return idxCol.has(id);
    if (Array.isArray(idxCol)) return idxCol.includes(id);
    if (typeof idxCol === 'object') return Object.prototype.hasOwnProperty.call(idxCol, id);
    return false;
  }

  function getIndexSize(idxCol) {
    if (!idxCol) return 0;
    if (typeof idxCol.size === 'number') return idxCol.size;
    if (Array.isArray(idxCol)) return idxCol.length;
    if (typeof idxCol === 'object') return Object.keys(idxCol).length;
    return 0;
  }

  function isSummaryPinned(id, summary, state) {
    if (summary && summary.annotations && summary.annotations.pinned) return true;
    const idxPinned =
      state && state.trajectorySummaries && state.trajectorySummaries.indexes && state.trajectorySummaries.indexes.pinned;
    return hasIndexKey(idxPinned, id);
  }

  function isSidebarVisibleSummary(id, summary, state) {
    if (!id || !summary) return false;
    if (summary.annotations && summary.annotations.archived) return false;
    if (summary.trajectoryMetadata && summary.trajectoryMetadata.parentConversationId) return false;
    if (summary.trajectoryMetadata && summary.trajectoryMetadata.isBattleModeFork) return false;
    if (
      summary.trajectoryMetadata &&
      summary.trajectoryMetadata.sourceMetadata &&
      summary.trajectoryMetadata.sourceMetadata.hideFromConversationList
    ) {
      return false;
    }
    if (SIDEBAR_IGNORED_TYPES.has(summary.trajectoryType)) return false;
    /* Antigravity partitions top-level conversations between `indexes.pinned` and `indexes.sidebar`
     * (`indexes.sidebar` excludes pinned conversations). Pinned items and external summaries are still visible. */
    if (isSummaryPinned(id, summary, state)) return true;
    const primarySummaries = state && state.trajectorySummaries && state.trajectorySummaries.summaries;
    if (primarySummaries && !Object.prototype.hasOwnProperty.call(primarySummaries, id)) {
      return true;
    }
    const idxSidebar =
      state && state.trajectorySummaries && state.trajectorySummaries.indexes && state.trajectorySummaries.indexes.sidebar;
    if (idxSidebar && getIndexSize(idxSidebar) > 0 && !hasIndexKey(idxSidebar, id)) {
      return false;
    }
    return true;
  }

  /* Left sidebar & Recents rely on native CSS `text-autospace: normal` (1/8em optical boundary, matching right-pane prose
   * without mutating DOM text nodes or polluting copied conversation titles with extra ASCII spaces). */
  let legacySidebarCjkRestored = false;
  function restoreLegacySidebarCjkNodes(force = false) {
    if (!force && legacySidebarCjkRestored) return;
    legacySidebarCjkRestored = true;
    document.querySelectorAll('[data-ag-orig-cjk]').forEach((el) => {
      const orig = el.getAttribute('data-ag-orig-cjk');
      el.removeAttribute('data-ag-orig-cjk');
      if (orig !== null && el.childNodes.length === 1 && el.firstChild && el.firstChild.nodeType === 3) {
        el.firstChild.nodeValue = orig;
      }
    });
  }

  function classifySidebarConversation(id, summary, state, activeId, hasFocus) {
    if (!isSidebarVisibleSummary(id, summary, state)) return null;

    const summaries = (state && state.trajectorySummaries && state.trajectorySummaries.summaries) || {};
    const byParent = state && state.trajectorySummaries && state.trajectorySummaries.indexes && state.trajectorySummaries.indexes.byParent;
    let waitingStep = (summary.waitingSteps && summary.waitingSteps[0]) || null;
    const rawChildren = byParent && byParent[id];
    if (!waitingStep && rawChildren) {
      const childIds =
        typeof rawChildren[Symbol.iterator] === 'function'
          ? rawChildren
          : typeof rawChildren === 'object'
            ? Object.keys(rawChildren)
            : [];
      for (const cid of childIds) {
        const ch = summaries[cid];
        if (ch && ch.waitingSteps && ch.waitingSteps.length) {
          waitingStep = ch.waitingSteps[0];
          break;
        }
      }
    }
    const title = String((summary.annotations && summary.annotations.title) || summary.summary || id);
    if (waitingStep) {
      return { kind: 'pending', subkind: pendingSubkindOf(waitingStep), title };
    }

    const runCls = classifyRunningSubkind(id, summary, state, bgStatusClient.getCachedState(id));
    if (runCls) {
      return {
        kind: 'running',
        subkind: runCls.subkind,
        detail: runCls.detail,
        needsBgLookup: runCls.needsBgLookup,
        title,
      };
    }

    if (!summary.notFullyIdle) {
      const marked = Boolean(summary.annotations && summary.annotations.markedAsUnread);
      const isFocusedHere = activeId === id && hasFocus;
      if (marked || !isFocusedHere) {
        const lastMod = protoSeconds(summary.lastModifiedTime);
        const remoteView = protoSeconds(summary.annotations && summary.annotations.lastUserViewTime);
        const localView = Number((state && state.conversation && state.conversation.localLastViewedTimes && state.conversation.localLastViewedTimes[id]) || 0);
        if (marked || (lastMod > 0 && lastMod > Math.max(remoteView, localView))) {
          return { kind: 'unread', subkind: 'dot', title };
        }
      }
    }
    return null;
  }

  const pendingGlyphSvg = iconPendingGlyph;

  function findSidebarBindings() {
    const sidebar = document.querySelector('[data-testid="conversation-list-sidebar"]');
    if (!sidebar) return null;
    let f = activeReactFiber(sidebar.firstElementChild || sidebar) || activeReactFiber(sidebar);
    let store = null;
    let router = null;
    let stepHandler = null;
    let actionsCtx = cachedSidebarActionsCtx;
    const groupsById = new Map();
    const projectLabels = new Map();

    const scanFiber = (startFiber, maxDepth) => {
      for (let cur = startFiber, d = 0; cur && d < maxDepth; d++, cur = cur.return) {
        const p = cur.memoizedProps;
        if (p && p.sidebarStore && !store) store = p.sidebarStore;
        if (p && p.sidebarRouter && !router) router = p.sidebarRouter;
        if (p && p.sidebarActions && !actionsCtx) actionsCtx = p.sidebarActions;
        if (p && Array.isArray(p.sidebarGroups) && !groupsById.size) {
          for (const g of p.sidebarGroups) {
            if (g && g.id) {
              groupsById.set(g.id, g.conversationIds || []);
              if (g.label || g.name) projectLabels.set(g.id, g.label || g.name);
            }
          }
        }
        if (!groupsById.size) {
          for (let s = cur.memoizedState; s; s = s.next) {
            const v = s.memoizedState;
            if (Array.isArray(v) && v.length && v[0] && Array.isArray(v[0].conversationIds)) {
              for (const g of v) {
                if (g && g.id) {
                  groupsById.set(g.id, g.conversationIds || []);
                  const lbl = g.label || g.name || g.title;
                  if (lbl) projectLabels.set(g.id, lbl);
                }
              }
              if (groupsById.size) break;
            }
          }
        }
        for (let dep = cur.dependencies && cur.dependencies.firstContext; dep; dep = dep.next) {
          const mv = dep.memoizedValue;
          if (!store && mv && mv.store && typeof mv.store.getState === 'function') {
            const st = mv.store.getState();
            if (st && st.trajectorySummaries && st.trajectorySummaries.summaries) {
              store = mv.store;
            }
          }
          if (!router && mv && typeof mv.navigate === 'function' && mv.state && mv.state.location) {
            router = mv;
          }
          if (!stepHandler && mv && mv.stepHandler && typeof mv.stepHandler.openConversation === 'function') {
            stepHandler = mv.stepHandler;
          }
          if (
            !actionsCtx &&
            mv &&
            (typeof mv.updateConversationAnnotations === 'function' || typeof mv.deleteCascadeTrajectory === 'function')
          ) {
            actionsCtx = mv;
          }
        }
        if (store && router && actionsCtx && groupsById.size) break;
      }
    };

    scanFiber(f, 36);
    if (!actionsCtx) {
      const anyRow = sidebar.querySelector('[data-testid="conversation-row-sidebar"]');
      if (anyRow) scanFiber(activeReactFiber(anyRow), 36);
    }
    if (!store) return null;
    if (actionsCtx) cachedSidebarActionsCtx = actionsCtx;

    const st = store.getState && store.getState();
    const rawProjects = (st && st.sidebarProjects && st.sidebarProjects.projects) || [];
    for (const p of rawProjects) {
      if (!p || !p.id || p.id === 'outside-of-project') continue;
      const lbl = p.id === 'default-cli-project' ? L('CLI 项目', 'CLI Project') : String(p.name || '').trim();
      if (lbl && !projectLabels.has(p.id)) projectLabels.set(p.id, lbl);
    }
    for (const hdr of sidebar.querySelectorAll('button[data-testid="project-header"]')) {
      const drop = hdr.closest('[data-sidebar-section-drop-id]');
      const pid = drop && drop.getAttribute('data-sidebar-section-drop-id');
      const lbl = hdr.getAttribute('data-project-label') || (hdr.textContent || '').trim();
      if (pid && lbl && !projectLabels.has(pid)) projectLabels.set(pid, lbl);
    }
    return { sidebar, store, router, stepHandler, actionsCtx, groupsById, projectLabels };
  }

  function resolveProjectHeaderId(btn) {
    const drop = btn.closest('[data-sidebar-section-drop-id]');
    if (drop) {
      const id = drop.getAttribute('data-sidebar-section-drop-id');
      if (id) return id;
    }
    for (let f = activeReactFiber(btn), d = 0; f && d < 10; f = f.return, d++) {
      const p = f.memoizedProps;
      if (p && typeof p.projectId === 'string' && p.projectId) return p.projectId;
      if (p && typeof p.brandedProjectId === 'string' && p.brandedProjectId) return p.brandedProjectId;
    }
    return '';
  }

  function clearAllFolderBadges() {
    document.querySelectorAll('.ag-claude-folder-badges').forEach((el) => el.remove());
    document.querySelectorAll('button[data-testid="project-header"][data-ag-folder-tip]').forEach((btn) => {
      const orig = btn.getAttribute('data-ag-orig-folder-title');
      btn.removeAttribute('data-ag-folder-tip');
      btn.removeAttribute('data-ag-orig-folder-title');
      if (orig) btn.setAttribute('title', orig);
      else btn.removeAttribute('title');
    });
  }

  function syncFolderStatusBadges(bindings, state, activeId, hasFocus) {
    if (!FEAT.folderStatus || !bindings) {
      clearAllFolderBadges();
      return;
    }
    const summaries = (state && state.trajectorySummaries && state.trajectorySummaries.summaries) || {};
    const headers = bindings.sidebar.querySelectorAll('button[data-testid="project-header"]');
    for (const btn of headers) {
      const host = btn.closest('.group\\/header') || btn.parentElement;
      if (!host) continue;
      if (!host.style.position && !host.classList.contains('relative')) {
        host.style.position = 'relative';
      }
      const collapsed = btn.getAttribute('aria-expanded') === 'false';
      const pid = collapsed ? resolveProjectHeaderId(btn) : '';
      const convIds = pid ? bindings.groupsById.get(pid) : null;
      let badgeWrap = host.querySelector(':scope > .ag-claude-folder-badges');

      if (!collapsed || !convIds || !convIds.length) {
        if (badgeWrap) badgeWrap.remove();
        if (btn.hasAttribute('data-ag-folder-tip')) {
          const orig = btn.getAttribute('data-ag-orig-folder-title');
          btn.removeAttribute('data-ag-folder-tip');
          btn.removeAttribute('data-ag-orig-folder-title');
          if (orig) btn.setAttribute('title', orig);
          else btn.removeAttribute('title');
        }
        continue;
      }

      const buckets = {
        pending: { kind: 'pending', count: 0, subkind: null, titles: [] },
        running: { kind: 'running', count: 0, subkind: 'orbit', items: [], titles: [] },
        unread: { kind: 'unread', count: 0, subkind: 'dot', titles: [] }
      };
      const seen = new Set();
      for (const cid of convIds) {
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        const cls = classifySidebarConversation(cid, summaries[cid], state, activeId, hasFocus);
        if (!cls) continue;
        const b = buckets[cls.kind];
        b.count += 1;
        if (cls.kind === 'running') {
          b.items.push({ subkind: cls.subkind || 'orbit', detail: cls.detail || '', title: cls.title || '' });
        } else if (!b.subkind) {
          b.subkind = cls.subkind;
        }
        if (b.titles.length < 3 && cls.title) b.titles.push(cls.title);
      }
      if (buckets.running.count > 0) {
        buckets.running.subkind = pickDominantRunningSubkind(buckets.running.items.map((x) => x.subkind));
      }

      const active = ['pending', 'running', 'unread'].map((k) => buckets[k]).filter((b) => b.count > 0);
      if (!active.length) {
        if (badgeWrap) badgeWrap.remove();
        if (btn.hasAttribute('data-ag-folder-tip')) {
          const orig = btn.getAttribute('data-ag-orig-folder-title');
          btn.removeAttribute('data-ag-folder-tip');
          btn.removeAttribute('data-ag-orig-folder-title');
          if (orig) btn.setAttribute('title', orig);
          else btn.removeAttribute('title');
        }
        continue;
      }

      const kindLabels = FEAT.i18n
        ? { pending: '待处理', running: '运行中', unread: '已完成未读' }
        : { pending: 'pending', running: 'running', unread: 'unread' };
      const summaryLine = active
        .map((b) => (FEAT.i18n ? `${b.count} 个${kindLabels[b.kind]}` : `${b.count} ${kindLabels[b.kind]}`))
        .join(' · ');
      const detailLines = active
        .flatMap((b) =>
          b.kind === 'running'
            ? b.items.slice(0, 3).map((it) => `${it.title} · ${formatRunningStatusTooltip(it, L)}`)
            : b.titles.map((t) => `${kindLabels[b.kind]}${FEAT.i18n ? '：' : ': '}${t}`)
        )
        .slice(0, 4);
      const tip = detailLines.length ? `${summaryLine}\n${detailLines.join('\n')}` : summaryLine;
      if (!btn.hasAttribute('data-ag-folder-tip')) {
        const orig = btn.getAttribute('title');
        if (orig) btn.setAttribute('data-ag-orig-folder-title', orig);
        btn.setAttribute('data-ag-folder-tip', 'true');
      }
      if (btn.getAttribute('title') !== tip) btn.setAttribute('title', tip);

      if (!badgeWrap) {
        badgeWrap = document.createElement('div');
        badgeWrap.className = 'ag-claude-folder-badges';
        badgeWrap.setAttribute('aria-hidden', 'true');
        host.appendChild(badgeWrap);
      }
      const sig = `${active.map((b) => `${b.kind}:${b.subkind}:${b.count}`).join('|')}`;
      if (badgeWrap.getAttribute('data-ag-sig') !== sig) {
        badgeWrap.setAttribute('data-ag-sig', sig);
        const doc = badgeWrap.ownerDocument || document;
        const { h: kh } = createDomKit(doc);
        const badgeNodes = active.slice(0, 2).map((b) => {
          const ico =
            b.kind === 'pending'
              ? iconPendingGlyph(b.subkind, doc)
              : b.kind === 'running'
                ? renderRunningGlyphEl(b.subkind, doc)
                : kh('span', { className: 'ag-claude-unread-dot' });
          return kh(
            'span',
            { className: 'ag-claude-folder-badge', 'data-kind': b.kind, ...(b.kind === 'running' ? { 'data-subkind': b.subkind || 'orbit' } : {}) },
            ico,
            kh('span', null, String(b.count))
          );
        });
        setChildren(badgeWrap, ...badgeNodes);
      }
    }
  }

  function formatRelativeAge(sec, nowSec) {
    if (!sec) return '';
    const diff = Math.max(0, nowSec - sec);
    if (diff < 60) return L('刚刚', 'now');
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  }

  function getSidebarListHost(sidebar) {
    if (!sidebar) return { host: null, container: null };
    const p = sidebar.parentElement;
    const isDedicatedWrap = Boolean(
      p &&
        p !== document.body &&
        !p.classList.contains('bg-sidebar') &&
        !p.querySelector('[data-testid="automations-button"], [data-testid="new-conversation-button"]')
    );
    const host = isDedicatedWrap ? p : sidebar;
    return { host, container: host && host.parentElement };
  }

  function resolveSummaryProjectInfo(id, summary, projectLabels, state) {
    const meta = (summary && summary.trajectoryMetadata) || {};
    let pid = String(meta.projectId || (summary && summary.projectId) || '');
    if ((!pid || pid === 'outside-of-project') && id && state) {
      const byProject = state.trajectorySummaries && state.trajectorySummaries.indexes && state.trajectorySummaries.indexes.byProject;
      if (byProject && typeof byProject === 'object') {
        for (const [candPid, rawIds] of Object.entries(byProject)) {
          if (!candPid || candPid === 'outside-of-project') continue;
          if (hasIndexKey(rawIds, id)) {
            pid = candPid;
            break;
          }
        }
      }
    }
    const rawProjects = (state && state.sidebarProjects && state.sidebarProjects.projects) || [];
    if (pid && pid !== 'outside-of-project') {
      if (projectLabels && projectLabels.has(pid)) return { id: pid, name: projectLabels.get(pid) };
      const found = rawProjects.find((p) => p && p.id === pid);
      if (found) {
        const nm = found.id === 'default-cli-project' ? L('CLI 项目', 'CLI Project') : String(found.name || '').trim();
        if (nm) return { id: pid, name: nm };
      }
      const uri = (meta.workspaceUris && meta.workspaceUris[0]) || '';
      const fallback = decodeURIComponent(String(uri).split('/').filter(Boolean).pop() || '');
      return { id: pid, name: fallback };
    }
    const wsUri = (meta.workspaceUris && meta.workspaceUris[0]) || '';
    if (wsUri) {
      const found = rawProjects.find((p) => p && Array.isArray(p.folderUris) && p.folderUris.includes(wsUri));
      if (found && found.id && found.id !== 'outside-of-project') {
        const nm = found.id === 'default-cli-project' ? L('CLI 项目', 'CLI Project') : String(found.name || '').trim();
        if (nm) return { id: found.id, name: nm };
      }
    }
    return { id: '', name: '' };
  }

  function navigateSidebarConversation(id, bindings) {
    if (!id) return;
    if (bindings && bindings.router && typeof bindings.router.navigate === 'function') {
      try {
        bindings.router.navigate({ to: '/c/$cascadeId', params: { cascadeId: id } });
        return;
      } catch {}
    }
    if (bindings && bindings.stepHandler && typeof bindings.stepHandler.openConversation === 'function') {
      try {
        bindings.stepHandler.openConversation(id);
        return;
      } catch {}
    }
    const link = document.querySelector(`a[href*="/c/${id}"]`);
    if (link && typeof link.click === 'function') {
      link.click();
      return;
    }
    if (typeof history === 'object' && typeof history.pushState === 'function') {
      history.pushState(null, '', `/c/${id}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }

  function triggerNewConversationFromSidebar(bindings) {
    const newBtn = document.querySelector('[data-testid="new-conversation-button"], a[href="/"]');
    if (newBtn && typeof newBtn.click === 'function') {
      try {
        newBtn.click();
        return;
      } catch {}
    }
    if (bindings && bindings.router && typeof bindings.router.navigate === 'function') {
      try {
        bindings.router.navigate({ to: '/' });
        return;
      } catch {}
    }
    if (typeof history === 'object' && typeof history.pushState === 'function') {
      history.pushState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }

  function getSidebarActionsCtx(bindings) {
    return (bindings && bindings.actionsCtx) || cachedSidebarActionsCtx || null;
  }

  async function mutateRecentConversationAnnotation(id, patch, bindings) {
    const act = getSidebarActionsCtx(bindings);
    if (!id || !act || typeof act.updateConversationAnnotations !== 'function') return false;
    try {
      await act.updateConversationAnnotations(id, patch, true);
      rtState.recentLastSig = '';
      scheduleSidebarSync();
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'pinned') && isNativeProjectsHidden()) {
        scheduleSidebarHideSync();
      }
      return true;
    } catch {
      return false;
    }
  }

  async function deleteRecentConversation(id, bindings) {
    const act = getSidebarActionsCtx(bindings);
    if (!id || !act || typeof act.deleteCascadeTrajectory !== 'function') return false;
    try {
      const wasActive = getActiveCascadeId() === id;
      await act.deleteCascadeTrajectory(id);
      if (wasActive) triggerNewConversationFromSidebar(bindings);
      rtState.recentLastSig = '';
      scheduleSidebarSync();
      return true;
    } catch {
      return false;
    }
  }

  function removeRecentSection() {
    closeRecentRowMenu('recent');
    clearRecentRenamingId();
    const el = document.getElementById('ag-claude-recent-section');
    if (el) el.remove();
    rtState.recentLastSig = '';
    lastRecentActiveId = '';
  }

  function syncRecentSection(bindings, state, activeId, hasFocus) {
    const isUnified = Boolean(FEAT.hideSidebarProjects);
    if ((!isUnified && !FEAT.recentSection) || !bindings) {
      removeRecentSection();
      return;
    }
    const { host: sbParent, container: sbGrand } = getSidebarListHost(bindings.sidebar);
    if (!sbParent || !sbGrand) return;

    const summaries = (state && state.trajectorySummaries && state.trajectorySummaries.summaries) || {};
    const list = [];
    for (const [id, summary] of Object.entries(summaries)) {
      if (!isSidebarVisibleSummary(id, summary, state)) continue;
      if (isSummaryPinned(id, summary, state)) continue;
      const status = classifySidebarConversation(id, summary, state, activeId, hasFocus);
      const rawTitle = (summary.annotations && summary.annotations.title) || summary.summary;
      const isLiveOrActiveUntitled =
        !rawTitle &&
        (id === activeId ||
          (status && (status.kind === 'running' || status.kind === 'pending')) ||
          Number(summary.stepCount || 0) > 0);
      if (!rawTitle && !isLiveOrActiveUntitled) continue;
      const title = rawTitle ? String(rawTitle) : L('新对话', 'New conversation');
      const updatedAt = Math.max(protoSeconds(summary.lastModifiedTime), protoSeconds(summary.createdTime));
      const priority = status && status.kind === 'pending' ? 3 : status && status.kind === 'running' ? 2 : 1;
      const projInfo = resolveSummaryProjectInfo(id, summary, bindings.projectLabels, state);
      list.push({
        id,
        title,
        project: projInfo.name,
        projectId: projInfo.id,
        updatedAt,
        status,
        priority
      });
    }
    if (!list.length && !isUnified) {
      removeRecentSection();
      return;
    }
    list.sort((a, b) => b.priority - a.priority || b.updatedAt - a.updatedAt);
    recentItemsById = new Map(list.map((it) => [it.id, it]));
    const limit = isUnified ? recentPageLimit : recentExpanded ? 8 : 4;
    const items = list.slice(0, limit);
    const total = list.length;
    const nowSec = Math.floor(Date.now() / 1000);
    const mode = isUnified ? 'unified' : 'compact';

    let sec = document.getElementById('ag-claude-recent-section');
    const desiredRef = isUnified ? sbParent.nextSibling : sbParent;
    const wrongParent = !sec || sec.parentElement !== sbGrand;
    const wrongPosition =
      sec &&
      sec.parentElement === sbGrand &&
      (isUnified ? sec.previousSibling !== sbParent : sec.nextSibling !== sbParent);

    if (wrongParent) {
      if (sec) sec.remove();
      sec = document.createElement('section');
      sec.id = 'ag-claude-recent-section';
      sec.setAttribute('data-ag-i18n-ignore', '1');
      sec.setAttribute('aria-label', L('最近对话', 'Recents'));
      sec.addEventListener('click', (ev) => {
        const newBtn = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-new]');
        if (newBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          closeRecentRowMenu();
          if (rtState.projectsViewOpen) closeProjectsView();
          triggerNewConversationFromSidebar(findSidebarBindings() || bindings);
          return;
        }
        const hdr = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-toggle]');
        if (hdr) {
          if (sec.getAttribute('data-mode') === 'unified') {
            rtState.unifiedRecentCollapsed = !rtState.unifiedRecentCollapsed;
            try {
              localStorage.setItem('ag_claude_ux_unified_recents_collapsed', rtState.unifiedRecentCollapsed ? '1' : '0');
            } catch {}
          } else {
            rtState.recentCollapsed = !rtState.recentCollapsed;
            try {
              localStorage.setItem('ag_claude_ux_recent_collapsed', rtState.recentCollapsed ? '1' : '0');
            } catch {}
          }
          persistUiPrefsToDaemon();
          rtState.recentLastSig = '';
          syncSidebarEnhancements();
          return;
        }
        const more = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-more]');
        if (more) {
          if (sec.getAttribute('data-mode') === 'unified') {
            recentPageLimit += 50;
          } else {
            recentExpanded = !recentExpanded;
          }
          rtState.recentLastSig = '';
          syncSidebarEnhancements();
          return;
        }
        const pinBtn = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-pin]');
        if (pinBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          closeRecentRowMenu();
          const cid = pinBtn.getAttribute('data-ag-recent-pin');
          mutateRecentConversationAnnotation(cid, { pinned: true }, findSidebarBindings() || bindings);
          return;
        }
        const menuBtn = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-menu]');
        if (menuBtn) {
          ev.preventDefault();
          ev.stopPropagation();
          const cid = menuBtn.getAttribute('data-ag-recent-menu');
          const item = recentItemsById.get(cid);
          const r = menuBtn.getBoundingClientRect();
          openRecentRowMenu(item, r.right + 4, r.bottom + 4);
          return;
        }
        if (ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-rename-input]')) {
          ev.stopPropagation();
          return;
        }
        const row = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-id]');
        if (row) {
          if (Date.now() - recentLastDragEndTs < 260) return;
          const cid = row.getAttribute('data-ag-recent-id');
          const renamingId = getRecentRenamingId();
          if (renamingId && renamingId === cid) return;
          closeRecentRowMenu();
          if (rtState.projectsViewOpen) closeProjectsView();
          const curBindings = findSidebarBindings() || bindings;
          navigateSidebarConversation(cid, curBindings);
          scheduleSidebarSync();
        }
      });
      sec.addEventListener('dragstart', (ev) => {
        if (
          ev.target &&
          ev.target.closest &&
          ev.target.closest('[data-ag-recent-pin], [data-ag-recent-menu], [data-ag-recent-rename-input], [data-ag-recent-open-proj]')
        ) {
          ev.preventDefault();
          return;
        }
        const row = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-id]');
        if (!row) return;
        const cid = row.getAttribute('data-ag-recent-id');
        const renamingId = getRecentRenamingId();
        if (!cid || (renamingId && renamingId === cid)) {
          ev.preventDefault();
          return;
        }
        const item = recentItemsById.get(cid);
        const title = (item && item.title) || row.getAttribute('data-ag-recent-title') || '';
        attachConversationDragTransfer(ev.dataTransfer, cid, title);
        row.setAttribute('data-dragging', 'true');
      });
      sec.addEventListener('dragend', (ev) => {
        recentLastDragEndTs = Date.now();
        const row = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-id]');
        if (row) row.removeAttribute('data-dragging');
        sec.querySelectorAll('[data-dragging="true"]').forEach((n) => n.removeAttribute('data-dragging'));
      });
      sec.addEventListener('contextmenu', (ev) => {
        if (sec.getAttribute('data-mode') !== 'unified') return;
        const row = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-id]');
        if (!row) return;
        const cid = row.getAttribute('data-ag-recent-id');
        const renamingId = getRecentRenamingId();
        if (renamingId && renamingId === cid) return;
        const item = recentItemsById.get(cid);
        if (!item) return;
        ev.preventDefault();
        ev.stopPropagation();
        openRecentRowMenu(item, ev.clientX + 2, ev.clientY + 2);
      });
      sec.addEventListener('keydown', (ev) => {
        const input = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-rename-input]');
        if (input) {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            ev.stopPropagation();
            commitRecentInlineRename(input, true);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            commitRecentInlineRename(input, false);
          }
          return;
        }
        const row = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-id]');
        if (row && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
          if (rtState.projectsViewOpen) closeProjectsView();
          const cid = row.getAttribute('data-ag-recent-id');
          navigateSidebarConversation(cid, findSidebarBindings() || bindings);
          scheduleSidebarSync();
        }
      });
      sec.addEventListener(
        'blur',
        (ev) => {
          const input = ev.target && ev.target.closest && ev.target.closest('[data-ag-recent-rename-input]');
          if (input) commitRecentInlineRename(input, true);
        },
        true
      );
      sbGrand.insertBefore(sec, desiredRef);
      rtState.recentLastSig = '';
      lastRecentActiveId = '';
    } else if (wrongPosition) {
      sbGrand.insertBefore(sec, desiredRef);
      rtState.recentLastSig = '';
      lastRecentActiveId = '';
    }

    if (sec.getAttribute('data-mode') !== mode) {
      sec.setAttribute('data-mode', mode);
      rtState.recentLastSig = '';
      lastRecentActiveId = '';
    }

    const curRenamingId = getRecentRenamingId();
    if (curRenamingId && sec.querySelector('[data-ag-recent-rename-input]')) {
      return;
    }

    const isCollapsed = isUnified ? rtState.unifiedRecentCollapsed : rtState.recentCollapsed;
    if (isCollapsed) {
      if (sec.getAttribute('data-collapsed') !== '1') sec.setAttribute('data-collapsed', '1');
    } else if (sec.hasAttribute('data-collapsed')) {
      sec.removeAttribute('data-collapsed');
    }
    const sig = `${mode}|${FEAT.i18n ? 1 : 0}|${isCollapsed ? 1 : 0}|${isUnified ? recentPageLimit : recentExpanded ? 1 : 0}|${curRenamingId}|${total}|${items
      .map((it) => {
        const ageSig = it.status && it.status.kind !== 'unread' ? '' : formatRelativeAge(it.updatedAt, nowSec);
        return `${it.id}:${it.title}:${it.project}:${hooks.getConversationBranchBadge?.(it.id) || ''}:${it.status ? `${it.status.kind}-${it.status.subkind}-${it.status.detail || ''}` : 'idle'}:${ageSig}`;
      })
      .join(';')}`;
    if (sig === rtState.recentLastSig) {
      if (activeId !== lastRecentActiveId) {
        sec.querySelectorAll('.ag-recent-row[data-ag-recent-id]').forEach((row) => {
          const want = row.getAttribute('data-ag-recent-id') === activeId ? 'true' : 'false';
          if (row.getAttribute('data-active') !== want) row.setAttribute('data-active', want);
        });
        lastRecentActiveId = activeId;
      }
      return;
    }
    rtState.recentLastSig = sig;
    lastRecentActiveId = activeId;
    sec.setAttribute('aria-label', L('最近对话', 'Recents'));

    const doc = sec.ownerDocument || document;
    const { h: kh } = createDomKit(doc);
    const hdrBtn = kh('button', { type: 'button', className: 'ag-recent-hdr', 'data-ag-recent-toggle': '', 'aria-expanded': !isCollapsed }, kh('span', null, L('最近对话', 'Recents')), kh('span', { className: 'ag-recent-chevron' }, '▾'));
    const headerEl = isUnified
      ? kh(
          'div',
          { className: 'ag-recent-hdr-bar' },
          hdrBtn,
          kh('button', { type: 'button', className: 'ag-recent-new-btn', 'data-ag-recent-new': '', title: L('新建对话', 'New conversation'), 'aria-label': L('新建对话', 'New conversation') }, iconPlus16(13, '1.55', {}, doc))
        )
      : hdrBtn;

    const moreEl = isUnified
      ? total > items.length
        ? kh('button', { type: 'button', className: 'ag-recent-more', 'data-ag-recent-more': '' }, FEAT.i18n ? `显示更多（还有 ${total - items.length} 条）` : `Show more (${total - items.length} left)`)
        : null
      : total > 4
        ? kh('button', { type: 'button', className: 'ag-recent-more', 'data-ag-recent-more': '' }, recentExpanded ? L('收起', 'Show less') : L('展开更多', 'Show more'))
        : null;

    const bodyNodes = isCollapsed
      ? []
      : items.length
        ? [
            kh(
              'div',
              { className: 'ag-recent-list' },
              items.map((it) => {
                const isAct = it.id === activeId;
                const isRenaming = isUnified && curRenamingId === it.id;
                const age = formatRelativeAge(it.updatedAt, nowSec);
                let sideNodes = [kh('span', null, age)];
                if (it.status && it.status.kind === 'pending') {
                  sideNodes = [kh('span', { className: 'ag-claude-folder-badge', 'data-kind': 'pending' }, iconPendingGlyph(it.status.subkind, doc))];
                } else if (it.status && it.status.kind === 'running') {
                  sideNodes = [renderRunningGlyphEl(it.status.subkind, doc)];
                } else if (it.status && it.status.kind === 'unread') {
                  sideNodes = [kh('span', { className: 'ag-claude-unread-dot' }), age && kh('span', null, age)];
                }
                const wtBranch = hooks.getConversationBranchBadge?.(it.id) || '';
                const tipParts = [it.title];
                if (it.status && it.status.kind === 'running') tipParts.push(formatRunningStatusTooltip(it.status, L));
                if (it.project) tipParts.push(`${L('所属项目：', 'Project: ')}${it.project}`);
                if (wtBranch) tipParts.push(`Worktree: ${wtBranch}`);
                const actionsEl =
                  isUnified && !isRenaming
                    ? kh(
                        'div',
                        { className: 'ag-recent-actions' },
                        kh('button', { type: 'button', className: 'ag-recent-act-btn', 'data-ag-recent-pin': it.id, title: L('置顶对话', 'Pin'), 'aria-label': L('置顶对话', 'Pin') }, iconRecentPin(doc)),
                        kh('button', { type: 'button', className: 'ag-recent-act-btn', 'data-ag-recent-menu': it.id, title: L('更多选项', 'More options'), 'aria-label': L('更多选项', 'More options') }, iconRecentMore(doc))
                      )
                    : null;
                const mainInner = isRenaming
                  ? kh('input', { type: 'text', className: 'ag-recent-rename-input', 'data-ag-recent-rename-input': it.id, 'data-orig-title': it.title, value: it.title })
                  : kh('div', { className: 'ag-recent-title' }, it.title);
                return kh(
                  'div',
                  {
                    className: 'ag-recent-row',
                    role: 'button',
                    tabindex: '0',
                    ...(isRenaming ? { 'data-renaming': 'true' } : { draggable: 'true' }),
                    'data-ag-recent-id': it.id,
                    'data-ag-recent-title': it.title,
                    'data-active': isAct ? 'true' : 'false',
                    ...(it.project ? { 'data-has-project': 'true' } : {}),
                    title: tipParts.join('\n'),
                  },
                  kh('div', { className: 'ag-recent-main' }, mainInner),
                  !isRenaming && kh('div', { className: 'ag-recent-side' }, sideNodes),
                  actionsEl
                );
              })
            ),
            moreEl,
          ]
        : [kh('div', { className: 'ag-recent-empty' }, L('暂无最近对话', 'No recent conversations'))];

    setChildren(sec, headerEl, ...bodyNodes);
  }

  function scheduleSidebarSync() {
    if (rtState.disposed || sidebarSyncTimer) return;
    sidebarSyncTimer = later(() => {
      sidebarSyncTimer = 0;
      syncSidebarEnhancements();
    }, 90);
  }

  function syncSidebarEnhancements() {
    if (rtState.disposed) return;
    restoreLegacySidebarCjkNodes();
    const unifiedRecentsOn = Boolean(FEAT.hideSidebarProjects);
    if (!FEAT.folderStatus && !FEAT.recentSection && !unifiedRecentsOn) {
      if (sidebarStoreUnsub) {
        sidebarStoreUnsub();
        sidebarStoreUnsub = null;
        rtState.sidebarStoreRef = null;
      }
      clearAllFolderBadges();
      removeRecentSection();
      return;
    }
    const bindings = findSidebarBindings();
    if (!bindings) {
      if (unifiedRecentsOn) clearSidebarHideNativeProjects();
      return;
    }
    if (rtState.sidebarStoreRef !== bindings.store) {
      if (sidebarStoreUnsub) sidebarStoreUnsub();
      rtState.sidebarStoreRef = bindings.store;
      if (typeof bindings.store.subscribe === 'function') {
        sidebarStoreUnsub = bindings.store.subscribe(() => {
          scheduleSidebarSync();
          if (isNativeProjectsHidden()) scheduleSidebarHideSync();
        });
      } else {
        sidebarStoreUnsub = null;
      }
    }
    const state = bindings.store.getState();
    const activeId = getActiveCascadeId();
    const hasFocus = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    const bgCandidates = [];
    const summaries = (state && state.trajectorySummaries && state.trajectorySummaries.summaries) || {};
    for (const [cid, sum] of Object.entries(summaries)) {
      if (!sum || sum.killed || !isSidebarVisibleSummary(cid, sum, state)) continue;
      const runCls = classifyRunningSubkind(cid, sum, state, null);
      if (runCls && runCls.needsBgLookup) {
        bgCandidates.push({
          id: cid,
          sig: `${protoSeconds(sum.lastModifiedTime)}:${sum.stepCount || 0}:${sum.backgroundTaskCount || 0}`,
        });
      }
    }
    bgStatusClient.syncCandidates(bgCandidates);
    syncFolderStatusBadges(bindings, state, activeId, hasFocus);
    syncRecentSection(bindings, state, activeId, hasFocus);
    hooks.syncSidebarProjects?.(bindings, state, activeId, hasFocus);
    if (hooks.isSidebarProjectsCapActive?.()) scheduleSidebarHideSync();
    hooks.syncConvProjectTopbar?.();
  }

  const onWindowSidebarEvent = () => scheduleSidebarSync();
  window.addEventListener('focus', onWindowSidebarEvent);
  window.addEventListener('blur', onWindowSidebarEvent);
  window.addEventListener('popstate', onWindowSidebarEvent);

  function dispose() {
    clearPinnedMeasureRetry();
    pinnedDragState = null;
    document.removeEventListener('pointerdown', onPinnedRowPointerDown, true);
    unbindPinnedDragWindowListeners();
    clearPinnedComposerDropHighlights();
    window.removeEventListener('focus', onWindowSidebarEvent);
    window.removeEventListener('blur', onWindowSidebarEvent);
    window.removeEventListener('popstate', onWindowSidebarEvent);
    bgStatusClient.dispose();
    if (sidebarStoreUnsub) {
      sidebarStoreUnsub();
      sidebarStoreUnsub = null;
      rtState.sidebarStoreRef = null;
    }
    clearAllFolderBadges();
    removeRecentSection();
    recentRowMenu.dispose();
    hideNativeProjects.dispose();
    restoreLegacySidebarCjkNodes(true);
  }

  return {
    RECENT_PIN_SVG,
    RECENT_MORE_SVG,
    RECENT_FOLDER_SVG,
    RECENT_RENAME_SVG,
    RECENT_ARCHIVE_SVG,
    RECENT_TRASH_SVG,
    syncSidebarEnhancements,
    syncSidebarHideNativeProjects,
    clearSidebarHideNativeProjects,
    syncPinnedSidebarRowTooltips,
    clearPinnedSidebarRowTooltips,
    attachConversationDragTransfer,
    attachFileDragTransfer,
    hasDroppedContextPayload,
    extractDroppedContextMentions,
    protoSeconds,
    isSummaryPinned,
    isSidebarVisibleSummary,
    findSidebarBindings,
    getSidebarListHost,
    navigateSidebarConversation,
    closeRecentRowMenu,
    syncRecentSection,
    scheduleSidebarSync,
    classifySidebarConversation,
    pendingGlyphSvg,
    renderRunningGlyphHtml,
    formatRunningStatusTooltip,
    formatRunningPillText,
    formatRunningBreakdownTooltip,
    pickDominantRunningSubkind,
    formatRelativeAge,
    openRecentRowMenu,
    mutateRecentConversationAnnotation,
    triggerNewConversationFromSidebar,
    dispose,
  };
}
