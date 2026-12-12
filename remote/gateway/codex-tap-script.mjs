/**
 * MAGA Remote Gateway — In-Page Isolated Tap Script for Codex Desktop (window.__agyCodexTap)
 * Zero third-party dependencies. Runs in Chromium renderer via CDP Runtime.evaluate.
 */

export const CODEX_TAP_VERSION = '1.3.3';

export function buildCodexTapScript({ ownerId = '' } = {}) {
  return `(() => {
  'use strict';
  const TAP_VERSION = ${JSON.stringify(CODEX_TAP_VERSION)};
  const TAP_OWNER_ID = ${JSON.stringify(String(ownerId || ''))};
  try {
    const prev = window.__agyCodexTap;
    if (prev && typeof prev.dispose === 'function') prev.dispose();
  } catch {}

  let seq = 0;
  let disposed = false;
  const pendingRpc = new Map();
  const activeServerRequests = new Map();
  const managerRequestsByKey = new Map();
  const managerKeysBySource = new Map();
  let appServicesRef = null;
  let appManagersSub = null;
  let managerClient = null;
  let managerPort1 = null;
  let recentSub = null;
  let threadSub = null;
  let timelineSub = null;
  const timelineMethods = new Set([
    'turn/started', 'turn/completed', 'item/started', 'item/completed',
    'item/agentMessage/delta', 'item/plan/delta',
  ]);
  let currentGeneration = '';
  let watchedManagerThreadId = '';

  function emitEvent(payload) {
    if (disposed) return;
    const fn = window.__agyCodexTapEvent;
    if (typeof fn !== 'function') return;
    try {
      fn(JSON.stringify(payload));
    } catch {}
  }

  function requireBridge() {
    const b = window.electronBridge;
    if (!b || typeof b.sendMessageFromView !== 'function') {
      const err = new Error('electron_bridge_unavailable');
      err.code = 'electron_bridge_unavailable';
      throw err;
    }
    return b;
  }

  function makeRpcError(rpcErr) {
    const msg = typeof rpcErr?.message === 'string' && rpcErr.message ? rpcErr.message : 'codex_rpc_error';
    const err = new Error(msg);
    err.code = rpcErr?.code === -32601 ? 'codex_method_not_found' : 'codex_rpc_error';
    if (rpcErr && typeof rpcErr === 'object') {
      err.rpcCode = rpcErr.code;
      err.data = rpcErr.data;
    }
    return err;
  }

  function isVisibleEl(el) {
    if (!el) return false;
    if (el.hidden === true) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof el.closest === 'function') {
      try {
        if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      } catch {}
    }
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) return false;
    if (typeof el.getClientRects === 'function') {
      try {
        const rects = el.getClientRects();
        if (rects && typeof rects.length === 'number') return rects.length > 0;
      } catch {}
    }
    if ('offsetParent' in el && el.offsetParent === null && el.style?.position !== 'fixed') {
      return false;
    }
    return true;
  }

  function cleanZeroWidth(raw) {
    return String(raw || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').replace(/\\u00A0/g, ' ').trim();
  }

  function readComposerDraft(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return cleanZeroWidth(el.value);
    // Codex renders unaccepted suggestions and the Tab hint inside the editor.
    // Filter only that widget on a copy, preserving typed text and inline mentions.
    const suggestion = '[data-cumberbatch][contenteditable="false"]';
    if (!el.querySelector?.(suggestion)) return cleanZeroWidth(el.innerText ?? el.textContent);
    const copy = el.cloneNode(true);
    for (const widget of copy.querySelectorAll(suggestion)) widget.remove();
    for (const br of copy.querySelectorAll('br')) br.replaceWith('\\n');
    for (const p of copy.querySelectorAll('p')) p.append('\\n');
    return cleanZeroWidth(copy.textContent);
  }

  function pickLastStrictlyVisible(nodes) {
    const arr = Array.from(nodes || []);
    for (let i = arr.length - 1; i >= 0; i -= 1) {
      if (isVisibleEl(arr[i])) return arr[i];
    }
    return null;
  }

  function normalizeSidebarThreadId(rawId) {
    const raw = String(rawId || '').trim();
    if (!raw || raw.includes(':client-new-thread:')) return '';
    const colon = raw.indexOf(':');
    return colon >= 0 ? raw.slice(colon + 1).trim() : raw;
  }

  function pickFirstVisible(nodes) {
    const arr = Array.from(nodes || []);
    for (let i = 0; i < arr.length; i += 1) {
      if (isVisibleEl(arr[i])) return arr[i];
    }
    return arr.length > 0 ? arr[0] : null;
  }

  const SHOW_MORE_RE = /^(展开显示|显示更多|展开余下|Show more|More)/i;
  const SHOW_LESS_RE = /^(收起|显示更少|Show less|Collapse)/i;

  function getRectHeight(el) {
    if (!el) return 0;
    if (typeof el.getBoundingClientRect === 'function') {
      try { return Number(el.getBoundingClientRect()?.height || 0); } catch {}
    }
    if (typeof el.getClientRects === 'function') {
      try { return Number(el.getClientRects()?.[0]?.height || 0); } catch {}
    }
    return 0;
  }

  function isSidebarScrollRoot(el) {
    if (!el) return false;
    if (typeof el.hasAttribute === 'function') return el.hasAttribute('data-app-action-sidebar-scroll');
    return el.getAttribute?.('data-app-action-sidebar-scroll') !== null && el.getAttribute?.('data-app-action-sidebar-scroll') !== undefined;
  }

  function scanSidebarProjectRow(doc, row, idx = 0) {
    const id = String(row.getAttribute?.('data-app-action-sidebar-project-id') || '').trim();
    const label = String(row.getAttribute?.('data-app-action-sidebar-project-label') || '').trim();
    const collapsedAttr = row.getAttribute?.('data-app-action-sidebar-project-collapsed');
    const collapsed = collapsedAttr !== null && collapsedAttr !== undefined && collapsedAttr !== ''
      ? collapsedAttr === 'true'
      : row.getAttribute?.('aria-expanded') === 'false';

    let box = row.parentElement || row;
    while (
      box &&
      box.parentElement &&
      box.parentElement !== doc.body &&
      box.parentElement !== doc.documentElement &&
      !isSidebarScrollRoot(box.parentElement) &&
      typeof box.parentElement.querySelectorAll === 'function' &&
      box.parentElement.querySelectorAll('[data-app-action-sidebar-project-row]').length === 1
    ) {
      box = box.parentElement;
    }

    const threadEls = typeof box.querySelectorAll === 'function'
      ? Array.from(box.querySelectorAll('[data-app-action-sidebar-thread-id]') || [])
      : [];
    const threadSet = new Set(threadEls);
    let visibleCount = 0, firstThreadId = '';
    for (const el of threadEls) {
      if (!isVisibleEl(el) || getRectHeight(el) <= 0) continue;
      visibleCount++;
      if (!firstThreadId) firstThreadId = normalizeSidebarThreadId(el.getAttribute?.('data-app-action-sidebar-thread-id'));
    }

    let showMoreBtn = null;
    let showLessBtn = null;
    let showMoreLabel = '';
    const btnEls = typeof box.querySelectorAll === 'function'
      ? Array.from(box.querySelectorAll('button, [role="button"]') || [])
      : [];
    for (const btn of btnEls) {
      if (!btn || btn === row) continue;
      if (typeof row.contains === 'function' && row.contains(btn)) continue;
      if (typeof btn.closest === 'function') {
        try {
          if (btn.closest('[data-app-action-sidebar-project-row]') === row) continue;
          if (btn.closest('[data-app-action-sidebar-thread-id]')) continue;
        } catch {}
      }
      if (threadSet.has(btn) || threadEls.some((te) => typeof te?.contains === 'function' && te.contains(btn))) continue;
      if (!isVisibleEl(btn) || getRectHeight(btn) <= 0) continue;
      const txt = cleanZeroWidth(btn.textContent || btn.innerText || btn.getAttribute?.('aria-label') || '')
        .replace(/\\s+/g, ' ')
        .trim();
      if (!txt) continue;
      if (!showMoreBtn && SHOW_MORE_RE.test(txt)) {
        showMoreBtn = btn;
        showMoreLabel = txt;
      } else if (!showLessBtn && SHOW_LESS_RE.test(txt)) {
        showLessBtn = btn;
      }
    }

    return {
      row,
      box,
      showMoreBtn,
      showLessBtn,
      entry: {
        id,
        label,
        collapsed,
        visibleCount,
        firstThreadId,
        hasShowMore: Boolean(showMoreBtn),
        hasShowLess: Boolean(showLessBtn),
        showMoreLabel,
        order: idx,
      },
    };
  }

  function findSidebarProjectScan(doc, { projectId = '', legacyProjectId = '', label = '' } = {}) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const rows = Array.from(doc.querySelectorAll('[data-app-action-sidebar-project-row]') || []).filter(Boolean);
    const idCandidates = [legacyProjectId, projectId].map((s) => String(s || '').trim()).filter(Boolean);
    const cleanLabel = String(label || '').trim();
    const matchBy = (pred) => {
      for (let idx = 0; idx < rows.length; idx += 1) {
        const row = rows[idx];
        const rid = String(row.getAttribute?.('data-app-action-sidebar-project-id') || '').trim();
        const rlabel = String(row.getAttribute?.('data-app-action-sidebar-project-label') || '').trim();
        if (pred(rid, rlabel)) return scanSidebarProjectRow(doc, row, idx);
      }
      return null;
    };
    if (idCandidates.length > 0) {
      for (const cid of idCandidates) {
        const hit = matchBy((rid) => rid === cid);
        if (hit) return hit;
      }
      const lowerIds = idCandidates.map((s) => s.toLowerCase());
      const hitCi = matchBy((rid) => Boolean(rid) && lowerIds.includes(rid.toLowerCase()));
      if (hitCi) return hitCi;
    }
    if (cleanLabel) {
      return matchBy((_, rlabel) => rlabel === cleanLabel)
        || matchBy((_, rlabel) => Boolean(rlabel) && rlabel.toLowerCase() === cleanLabel.toLowerCase());
    }
    return null;
  }

  function inspectSidebarProjects() {
    const doc = window.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const rows = Array.from(doc.querySelectorAll('[data-app-action-sidebar-project-row]') || []);
    const result = [];
    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx];
      if (!row) continue;
      result.push(scanSidebarProjectRow(doc, row, idx).entry);
    }
    return result;
  }

  function setSidebarProjectState({ projectId = '', legacyProjectId = '', label = '', collapsed, expandedMore } = {}) {
    const doc = window.document;
    let scan = findSidebarProjectScan(doc, { projectId, legacyProjectId, label });
    const domPid = String(scan?.entry?.id || '').trim();
    let clickedCollapse = false;
    let clickedMore = false;
    let usedAtomFallback = false;

    if (typeof collapsed === 'boolean') {
      if (scan?.row) {
        if (Boolean(scan.entry.collapsed) !== collapsed && typeof scan.row.click === 'function') {
          scan.row.click();
          clickedCollapse = true;
        }
      } else {
        const atomPid = String(legacyProjectId || projectId || '').trim();
        if (atomPid) {
          syncPersistedAtom('sidebar-project-expanded-v1-codex:' + atomPid, !collapsed).catch(() => {});
          usedAtomFallback = true;
        }
      }
    }

    if (typeof expandedMore === 'boolean' && scan?.box) {
      if (clickedCollapse && doc) scan = scanSidebarProjectRow(doc, scan.row, scan.entry.order);
      const btn = expandedMore ? scan.showMoreBtn : scan.showLessBtn;
      if (btn && typeof btn.click === 'function') {
        btn.click();
        clickedMore = true;
      }
    }

    if (typeof scheduleSidebarProjectsCheck === 'function') scheduleSidebarProjectsCheck();
    return {
      ok: true,
      matched: Boolean(scan?.row),
      domProjectId: domPid || '',
      clickedCollapse,
      clickedMore,
      usedAtomFallback,
      sidebarProjects: inspectSidebarProjects(),
    };
  }

  function inspectDesktopUi(opts) {
    const includeSidebar = !(opts && opts.includeSidebar === false);
    const doc = window.document;
    if (!doc) {
      return {
        ok: true,
        windowFocused: false,
        visibilityState: 'hidden',
        selectedSidebar: { rawThreadId: '', threadId: '', hostId: '', title: '', projectId: '', isClientDraft: false },
        activeThreadId: '',
        visibleResponseThreadId: '',
        visibleResponseTurnId: '',
        composer: { present: false, editable: false, draftText: '', hasUnsentDraft: false, effort: '', modelLabel: '' },
        activeRequestCards: [],
        sidebarProjects: [],
      };
    }

    const selRow = pickFirstVisible(
      doc.querySelectorAll('[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-id][aria-selected="true"], [data-app-action-sidebar-thread-id][aria-current="page"]')
    );
    const rawThreadId = String(selRow?.getAttribute?.('data-app-action-sidebar-thread-id') || '').trim();
    const hostId = String(
      selRow?.getAttribute?.('data-app-action-sidebar-thread-host-id') ||
      (rawThreadId.includes(':') ? rawThreadId.split(':')[0] : '')
    ).trim();
    const selTitle = String(
      selRow?.getAttribute?.('data-app-action-sidebar-thread-title') ||
      selRow?.getAttribute?.('aria-label') ||
      selRow?.textContent ||
      ''
    ).replace(/\\s+/g, ' ').trim();
    const selProjId = String(
      selRow?.getAttribute?.('data-app-action-sidebar-project-id') ||
      selRow?.closest?.('[data-app-action-sidebar-project-id]')?.getAttribute?.('data-app-action-sidebar-project-id') ||
      ''
    ).trim();

    const respNode = pickLastStrictlyVisible(doc.querySelectorAll('[data-response-update-thread]'));
    const turnNode = respNode?.getAttribute?.('data-response-update-turn')
      ? respNode
      : pickLastStrictlyVisible(doc.querySelectorAll('[data-response-update-turn]'));
    const visibleResponseThreadId = String(respNode?.getAttribute?.('data-response-update-thread') || '').trim();
    const visibleResponseTurnId = String(turnNode?.getAttribute?.('data-response-update-turn') || '').trim();
    const isClientDraft = rawThreadId.includes(':client-new-thread:');
    const sidebarThreadId = isClientDraft ? '' : normalizeSidebarThreadId(rawThreadId);
    const activeThreadId = isClientDraft ? '' : (sidebarThreadId || visibleResponseThreadId);

    const editableEl = pickFirstVisible(
      doc.querySelectorAll(
        '[data-codex-composer][contenteditable="true"], [data-codex-composer] [contenteditable="true"], [data-composer-input] [contenteditable="true"], [data-codex-composer] textarea, [data-composer-input] textarea, textarea[data-codex-composer]'
      )
    );
    const composerWrap = editableEl || pickFirstVisible(doc.querySelectorAll('[data-codex-composer], [data-composer-input]'));
    const present = Boolean(composerWrap && isVisibleEl(composerWrap));
    const editable = Boolean(
      editableEl &&
      !editableEl.disabled &&
      editableEl.getAttribute?.('aria-disabled') !== 'true' &&
      (editableEl.tagName === 'TEXTAREA' ||
        editableEl.tagName === 'INPUT' ||
        editableEl.isContentEditable === true ||
        editableEl.getAttribute?.('contenteditable') === 'true')
    );
    const draftText = readComposerDraft(editableEl);
    const reasonEl = doc.querySelector('[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort], [data-selected-reasoning-effort]');
    const effort = String(reasonEl?.getAttribute?.('data-selected-reasoning-effort') || '').trim();
    const modelEl = doc.querySelector('[data-composer-navigation-target="model"]');
    const modelLabel = String(
      modelEl?.textContent ||
      reasonEl?.querySelector?.('[data-model-label], span')?.textContent ||
      ''
    ).replace(/\\s+/g, ' ').trim();

    // Strictly scan [data-codex-composer-request] ONLY; never match generic role="dialog" previews.
    const activeRequestCards = [];
    for (const card of Array.from(doc.querySelectorAll('[data-codex-composer-request]'))) {
      if (!isVisibleEl(card)) continue;
      const hasOptions = Boolean(card.querySelector?.('button, [role="option"], [role="radio"], [role="checkbox"], select'));
      const hasFreeText = Boolean(card.querySelector?.('input:not([type="hidden"]), textarea, [contenteditable="true"]'));
      const summary = String(card.getAttribute?.('data-codex-composer-request') || card.textContent || '')
        .replace(/\\s+/g, ' ')
        .trim()
        .slice(0, 160);
      activeRequestCards.push({ present: true, summary, hasOptions, hasFreeText });
    }

    return {
      ok: true,
      windowFocused: typeof doc.hasFocus === 'function' ? Boolean(doc.hasFocus()) : false,
      visibilityState: doc.visibilityState || 'visible',
      selectedSidebar: {
        rawThreadId,
        threadId: sidebarThreadId,
        hostId,
        title: selTitle,
        projectId: selProjId,
        isClientDraft,
      },
      activeThreadId,
      visibleResponseThreadId,
      visibleResponseTurnId,
      composer: {
        present,
        editable,
        draftText,
        hasUnsentDraft: Boolean(present && draftText.length > 0),
        effort,
        modelLabel,
      },
      activeRequestCards,
      sidebarProjects: includeSidebar ? inspectSidebarProjects() : null,
    };
  }

  async function rpc(method, params = {}, timeoutMs = 12000) {
    await servicesReady;
    if (disposed) throw Object.assign(new Error('tap_disposed'), { code: 'tap_disposed' });
    const server = appServicesRef?.appServer;
    const useService = typeof server?.request === 'function';
    const bridge = useService ? null : requireBridge();
    seq += 1;
    const id = 'agy-cdp-' + seq + '-' + Math.random().toString(36).slice(2, 8);
    const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 12000;

    const request = { id, method, params: params ?? {} };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        if (method !== 'turn/start' && method !== 'turn/steer') {
          try {
            const abandoned = useService
              ? server.abandon?.('local', id)
              : bridge.sendMessageFromView({ type: 'mcp-request-abandon', hostId: 'local', requestId: id, id });
            Promise.resolve(abandoned).catch(() => {});
          } catch {}
        }
        reject(Object.assign(new Error('codex_request_timeout:' + method), { code: 'codex_request_timeout' }));
      }, ms);
      pendingRpc.set(id, { resolve, reject, timer, method });
      function failDispatch(err) {
        if (!pendingRpc.delete(id)) return;
        clearTimeout(timer);
        reject(err);
      }
      try {
        // New desktop builds deliver mcp-response via window or return it directly.
        // A rejected dispatch may already have reached the host. Never replay a write.
        const sent = useService
          ? server.request({ hostId: 'local', request, timeoutMs: ms })
          : bridge.sendMessageFromView({ type: 'mcp-request', hostId: 'local', request });
        Promise.resolve(sent).then((reply) => {
          if (!useService || !reply) return;
          try {
            if (reply.type === 'mcp-response' && reply.message?.id === id) onWindowMessage({ data: reply });
          } finally {
            reply[Symbol.dispose]?.();
          }
        }).catch(failDispatch);
      } catch (err) {
        failDispatch(err);
      }
    });
  }

  async function sendManagerReply(method, threadId, rawId, result) {
    if (!managerClient || !threadId) return false;
    try {
      if (method === 'item/tool/requestUserInput') {
        await managerClient.replyWithUserInputResponse(threadId, rawId, result);
        return true;
      }
      if (method === 'item/tool/requestOptionPicker') {
        await managerClient.replyWithOptionPickerResponse(threadId, rawId, result);
        return true;
      }
      if (method === 'item/commandExecution/requestApproval') {
        await managerClient.replyWithCommandExecutionApprovalDecision(threadId, rawId, result?.decision ?? result);
        return true;
      }
      if (method === 'item/fileChange/requestApproval') {
        await managerClient.replyWithFileChangeApprovalDecision(threadId, rawId, result?.decision ?? result);
        return true;
      }
      if (method === 'item/permissions/requestApproval') {
        await managerClient.replyWithPermissionsRequestApprovalResponse(threadId, rawId, result);
        return true;
      }
    } catch {}
    return false;
  }

  function clearTrackedServerRequest(key) {
    activeServerRequests.delete(key);
    managerRequestsByKey.delete(key);
    for (const set of managerKeysBySource.values()) set.delete(key);
  }

  async function respondServerRequest({ id, threadId = '', requestMethod = '', result = {} } = {}) {
    await servicesReady;
    if (disposed) throw Object.assign(new Error('tap_disposed'), { code: 'tap_disposed' });
    if (id === undefined || id === null) {
      throw Object.assign(new Error('invalid_request_id'), { code: 'invalid_request_id' });
    }
    const key = String(id);
    const tracked = activeServerRequests.get(key);
    const rawId = tracked ? tracked.rawId : id;
    const resolvedThreadId = threadId || tracked?.conversationId || tracked?.threadId || '';
    const resolvedMethod = requestMethod || tracked?.method || '';
    if (await sendManagerReply(resolvedMethod, resolvedThreadId, rawId, result)) {
      clearTrackedServerRequest(key);
      return { ok: true, id: rawId, via: 'manager' };
    }
    const reply = {
      hostId: 'local',
      threadId: resolvedThreadId,
      requestMethod: resolvedMethod,
      response: { id: rawId, result: result ?? {} },
    };
    const server = appServicesRef?.appServer;
    if (typeof server?.respond === 'function') await server.respond(reply);
    else await requireBridge().sendMessageFromView({ type: 'mcp-response', ...reply });
    clearTrackedServerRequest(key);
    return { ok: true, id: rawId, via: server?.respond ? 'appServer' : 'bridge' };
  }

  async function syncPersistedAtom(key, value) {
    if (disposed) throw Object.assign(new Error('tap_disposed'), { code: 'tap_disposed' });
    const state = appServicesRef?.applicationState;
    if (typeof state?.updatePersistedAtom === 'function') await state.updatePersistedAtom(key, value, undefined);
    else await requireBridge().sendMessageFromView({ type: 'persisted-atom-update', key, value });
    return { ok: true, key };
  }

  function notifyPinnedThreadsUpdated() {
    try {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'pinned-threads-updated' },
        origin: window.location.origin,
        source: window,
      }));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || 'notify_pinned_failed' };
    }
  }

  function openThreadInDesktop(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return { ok: false, error: 'invalid_thread_id' };
    try {
      if (disposed) return { ok: false, error: 'tap_disposed' };
      const app = appServicesRef?.desktopApplication;
      const target = { threadId: tid, path: '/local/' + tid };
      const opened = typeof app?.openInMainWindow === 'function'
        ? app.openInMainWindow(target)
        : requireBridge().sendMessageFromView({ type: 'open-in-main-window', ...target });
      Promise.resolve(opened).catch(() => {});
      scheduleActiveThreadCheck();
      return { ok: true, threadId: tid };
    } catch (err) {
      return { ok: false, error: err?.message || 'open_in_main_window_failed' };
    }
  }

  function onWindowMessage(ev) {
    if (disposed) return;
    const data = ev?.data;
    if (!data || typeof data !== 'object') return;
    const type = String(data.type || '');

    if (type === 'mcp-response') {
      const msg = data.message;
      const idKey = msg && msg.id !== undefined && msg.id !== null ? String(msg.id) : '';
      const entry = idKey ? pendingRpc.get(idKey) : null;
      if (!entry) return;
      pendingRpc.delete(idKey);
      clearTimeout(entry.timer);
      if (msg.error !== undefined && msg.error !== null) {
        entry.reject(makeRpcError(msg.error));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (type === 'mcp-notification') {
      const body = typeof data.method === 'string' ? data : (data.message || data.request || data);
      const method = String(body?.method || '');
      if (!method) return;
      // The window still mirrors some events. Keep one ordered source per timeline.
      if (timelineSub?.ready && (data.hostId || 'local') === 'local' && timelineMethods.has(method)) return;
      const params = body?.params ?? {};
      if (method === 'serverRequest/resolved' && params?.requestId !== undefined && params?.requestId !== null) {
        clearTrackedServerRequest(String(params.requestId));
      }
      emitEvent({ type: 'mcp-notification', hostId: data.hostId || 'local', method, params });
      return;
    }

    if (type === 'mcp-request') {
      const req = data.request || data.message || data;
      const reqId = req?.id;
      const method = String(req?.method || '');
      if (reqId === undefined || reqId === null || !method) return;
      if (typeof reqId === 'string' && reqId.startsWith('agy-cdp-')) return;
      const params = req?.params ?? {};
      activeServerRequests.set(String(reqId), {
        rawId: reqId,
        method,
        threadId: String(params?.threadId || ''),
      });
      emitEvent({ type: 'mcp-request', hostId: data.hostId || 'local', request: { id: reqId, method, params } });
      return;
    }

    if (type === 'request-user-input-auto-resolution-changed' || type === 'request-user-input-auto-resolution-snapshot') {
      emitEvent({
        type: 'request-user-input-auto-resolution-changed',
        hostId: data.hostId || 'local',
        change: data.change || null,
        ...(Array.isArray(data.pendingRequests) ? { pendingRequests: data.pendingRequests } : {}),
      });
      return;
    }

    if (type === 'local-thread-activity-changed' || type === 'persisted-atom-updated') {
      emitEvent({ ...data, type });
      if (type === 'local-thread-activity-changed') scheduleActiveThreadCheck();
    }
  }

  let lastEmittedActiveThreadId = '';
  let lastSidebarProjectsSig = '';
  let activeCheckTimers = [];
  let activePollTimer = null;
  let sidebarDebounceTimer = null;
  let sidebarObserver = null;
  let sidebarObserverTarget = null;

  function sidebarProjectsSig(list) {
    if (!Array.isArray(list) || list.length === 0) return '';
    return list
      .map((p) => [p.id, p.label, p.collapsed ? '1' : '0', p.visibleCount, p.firstThreadId, p.hasShowMore ? '1' : '0', p.hasShowLess ? '1' : '0', p.showMoreLabel, p.order].join('|'))
      .join('\\n');
  }

  function emitSidebarProjectsIfChanged() {
    if (disposed) return;
    const sidebarProjects = inspectSidebarProjects();
    const sig = sidebarProjectsSig(sidebarProjects);
    if (sig !== lastSidebarProjectsSig) {
      lastSidebarProjectsSig = sig;
      emitEvent({ type: 'sidebar_projects_changed', sidebarProjects });
    }
  }

  function scheduleSidebarProjectsCheck() {
    if (disposed) return;
    if (sidebarDebounceTimer) clearTimeout(sidebarDebounceTimer);
    sidebarDebounceTimer = setTimeout(() => {
      sidebarDebounceTimer = null;
      emitSidebarProjectsIfChanged();
    }, 350);
  }

  function ensureSidebarObserver() {
    if (disposed || typeof MutationObserver !== 'function') return;
    const doc = window.document;
    if (!doc) return;
    const scrollEl = typeof doc.querySelector === 'function' ? doc.querySelector('[data-app-action-sidebar-scroll]') : null;
    const container = scrollEl || doc.body || doc.documentElement || null;
    if (!container || container === sidebarObserverTarget) return;
    if (sidebarObserver) {
      try { sidebarObserver.disconnect(); } catch {}
      sidebarObserver = null;
    }
    try {
      sidebarObserver = new MutationObserver(() => {
        if (sidebarObserverTarget !== scrollEl && typeof doc.querySelector === 'function' && doc.querySelector('[data-app-action-sidebar-scroll]')) {
          ensureSidebarObserver();
        }
        scheduleSidebarProjectsCheck();
      });
      sidebarObserver.observe(container, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-app-action-sidebar-project-collapsed', 'data-app-action-sidebar-thread-id', 'aria-expanded', 'hidden', 'aria-hidden', 'style', 'class'],
      });
      sidebarObserverTarget = container;
    } catch {
      sidebarObserver = null;
      sidebarObserverTarget = null;
    }
  }

  function emitActiveThreadIfChanged() {
    if (disposed) return;
    const ui = inspectDesktopUi();
    const nextId = String(ui?.activeThreadId || '');
    if (nextId !== lastEmittedActiveThreadId) {
      lastEmittedActiveThreadId = nextId;
      emitEvent({
        type: 'desktop-active-thread-changed',
        activeThreadId: nextId,
        visibleResponseThreadId: String(ui?.visibleResponseThreadId || ''),
      });
    }
  }

  function scheduleActiveThreadCheck() {
    if (disposed) return;
    for (const ms of [80, 320]) {
      const t = setTimeout(() => {
        activeCheckTimers = activeCheckTimers.filter((x) => x !== t);
        emitActiveThreadIfChanged();
      }, ms);
      activeCheckTimers.push(t);
    }
  }

  window.addEventListener('message', onWindowMessage);
  window.addEventListener('popstate', scheduleActiveThreadCheck);
  window.addEventListener('hashchange', scheduleActiveThreadCheck);
  window.addEventListener('focus', scheduleActiveThreadCheck);
  if (window.document && typeof window.document.addEventListener === 'function') {
    window.document.addEventListener('click', scheduleActiveThreadCheck, true);
    window.document.addEventListener('keydown', scheduleActiveThreadCheck, true);
    window.document.addEventListener('visibilitychange', scheduleActiveThreadCheck);
  }
  if (typeof setInterval === 'function') {
    activePollTimer = setInterval(() => {
      if (window.document?.visibilityState === 'hidden') return;
      ensureSidebarObserver();
      emitActiveThreadIfChanged();
    }, 2000);
  }
  ensureSidebarObserver();

  function disposeHandle(h) {
    if (!h) return;
    try {
      if (typeof Symbol !== 'undefined' && Symbol.dispose && typeof h[Symbol.dispose] === 'function') {
        h[Symbol.dispose]();
        return;
      }
      if (typeof h.dispose === 'function') {
        Promise.resolve(h.dispose()).catch(() => {});
        return;
      }
      if (typeof h.unsubscribe === 'function') {
        Promise.resolve(h.unsubscribe()).catch(() => {});
        return;
      }
      if (typeof h.close === 'function') {
        Promise.resolve(h.close()).catch(() => {});
        return;
      }
      if (typeof h === 'function') {
        Promise.resolve(h()).catch(() => {});
      }
    } catch {}
  }

  function createSubHolder() {
    return { raw: null, resolved: null, disposed: false };
  }

  function disposeSubHolder(holder) {
    if (!holder) return;
    holder.disposed = true;
    if (holder.resolved) {
      disposeHandle(holder.resolved);
      holder.resolved = null;
      holder.raw = null;
      return;
    }
    if (holder.raw) {
      disposeHandle(holder.raw);
      holder.raw = null;
    }
  }

  function bindSubHolder(holder, rawSub) {
    if (!rawSub) return holder;
    if (holder.disposed) {
      disposeHandle(rawSub);
      return holder;
    }
    holder.raw = rawSub;
    if (typeof rawSub.then === 'function') {
      Promise.resolve(rawSub).then(
        (val) => {
          if (holder.disposed) {
            if (val && val !== rawSub) disposeHandle(val);
            return;
          }
          if (val && val !== rawSub) holder.resolved = val;
        },
        () => {}
      );
    }
    return holder;
  }

  function syncThreadRequests(sourceKey, entries) {
    if (disposed) return;
    const list = Array.isArray(entries) ? entries : (entries ? [entries] : []);
    const prevSet = managerKeysBySource.get(sourceKey) || new Set();
    const nextSet = new Set();
    const coveredThreadIds = new Set();

    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const summary = entry.summary && typeof entry.summary === 'object' ? entry.summary : null;
      const threadId = String(summary?.id || entry.id || entry.threadId || entry.conversationId || '').trim();
      if (threadId) coveredThreadIds.add(threadId);
      const threadTitle = String(
        summary?.name || summary?.title || summary?.preview || entry.name || entry.title || entry.preview || ''
      ).trim();

      const rawReqs = [];
      if (Array.isArray(entry.requests)) rawReqs.push(...entry.requests);
      if (entry.pendingRequest) rawReqs.push(entry.pendingRequest);

      const seenInEntry = new Set();
      for (const req of rawReqs) {
        if (!req || typeof req !== 'object') continue;
        const reqId = req.id;
        const method = String(req.method || '');
        if (reqId === undefined || reqId === null || !method) continue;
        const key = String(reqId);
        if (seenInEntry.has(key)) continue;
        seenInEntry.add(key);

        const rawParams = req.params && typeof req.params === 'object' ? req.params : {};
        const reqThreadId = String(rawParams.threadId || threadId);
        const conversationId = threadId || reqThreadId;
        nextSet.add(key);

        activeServerRequests.set(key, {
          rawId: reqId,
          method,
          threadId: reqThreadId,
          conversationId,
          viaManager: true,
        });

        if (!managerRequestsByKey.has(key)) {
          managerRequestsByKey.set(key, {
            rawId: reqId,
            method,
            threadId: reqThreadId,
            conversationId,
            params: rawParams,
            sourceKey,
          });
          emitEvent({
            type: 'mcp-request',
            hostId: 'local',
            request: {
              id: reqId,
              method,
              params: { ...rawParams, threadId: reqThreadId },
            },
            threadTitle,
          });
        }
      }
    }

    const candidateKeys = new Set(prevSet);
    for (const [k, info] of managerRequestsByKey) {
      if ((info.threadId && coveredThreadIds.has(info.threadId)) || (info.conversationId && coveredThreadIds.has(info.conversationId))) {
        if (!nextSet.has(k)) candidateKeys.add(k);
      }
    }
    managerKeysBySource.set(sourceKey, nextSet);

    for (const key of candidateKeys) {
      if (nextSet.has(key)) continue;
      let presentElsewhere = false;
      for (const [otherSource, otherSet] of managerKeysBySource) {
        if (otherSource !== sourceKey && otherSet.has(key)) {
          presentElsewhere = true;
          break;
        }
      }
      if (presentElsewhere) continue;
      const prev = managerRequestsByKey.get(key);
      managerRequestsByKey.delete(key);
      activeServerRequests.delete(key);
      if (prev) {
        emitEvent({
          type: 'mcp-notification',
          hostId: 'local',
          method: 'serverRequest/resolved',
          params: { threadId: prev.threadId, requestId: prev.rawId },
        });
      }
    }
  }

  function teardownManagerConnection() {
    disposeSubHolder(timelineSub);
    timelineSub = null;
    disposeSubHolder(recentSub);
    recentSub = null;
    disposeSubHolder(threadSub);
    threadSub = null;
    const client = managerClient;
    managerClient = null;
    currentGeneration = '';
    if (client) disposeHandle(client);
    const port = managerPort1;
    managerPort1 = null;
    if (port && typeof port.close === 'function') {
      try { port.close(); } catch {}
    }
  }

  function subscribeTimeline(client) {
    // New desktop builds send item completions and text deltas only over the manager port.
    if (!appServicesRef?.appServer) return;
    const holder = createSubHolder();
    timelineSub = holder;
    const fallback = () => {
      if (timelineSub !== holder) return;
      timelineSub = null;
      disposeSubHolder(holder);
    };
    try {
      const raw = client.subscribe({
        type: 'notification',
        key: { hostId: 'local' },
        methods: Array.from(timelineMethods),
        listener: (event) => {
          if (disposed || timelineSub !== holder || !timelineMethods.has(event?.method)) return;
          holder.ready = true;
          emitEvent({ type: 'mcp-notification', hostId: 'local', method: event.method, params: event.params });
        },
      });
      bindSubHolder(holder, raw);
      raw?.onRpcBroken?.(fallback);
      Promise.resolve(raw).then((sub) => {
        if (timelineSub !== holder) return;
        if (!sub) return fallback();
        sub.onRpcBroken?.(fallback);
        holder.ready = true;
      }).catch(fallback);
    } catch {
      fallback();
    }
  }

  function subscribeThreadListState(tid) {
    disposeSubHolder(threadSub);
    threadSub = null;
    if (disposed || !managerClient || !tid) return;
    const myGen = currentGeneration;
    const holder = createSubHolder();
    threadSub = holder;
    try {
      const rawSub = managerClient.subscribe({
        type: 'thread',
        key: { hostId: 'local', threadId: tid },
        field: 'listState',
        listener: (ls) => {
          if (disposed || currentGeneration !== myGen) return;
          if (ls && typeof ls === 'object') {
            syncThreadRequests('thread', [{ threadId: tid, ...ls }]);
          }
        },
      });
      bindSubHolder(holder, rawSub);
    } catch {
      disposeSubHolder(holder);
      if (threadSub === holder) threadSub = null;
    }
  }

  function connectManagerPort(rawGeneration, rpcFactory) {
    const genKey = rawGeneration !== undefined && rawGeneration !== null ? String(rawGeneration).trim() : '';
    if (!genKey || genKey === currentGeneration || disposed) return;
    if (typeof MessageChannel !== 'function' || typeof window.postMessage !== 'function') return;
    teardownManagerConnection();
    let port1 = null;
    let port2 = null;
    let client = null;
    try {
      const ch = new MessageChannel();
      port1 = ch.port1;
      port2 = ch.port2;
      const origin = window.location?.origin || '*';
      window.postMessage(
        { type: 'codex_desktop:connect-app-server-manager', hostId: 'local', generation: rawGeneration },
        origin,
        [port2]
      );
      client = rpcFactory(port1);
      if (!client || typeof client.subscribe !== 'function') {
        disposeHandle(client);
        try { port1?.close?.(); } catch {}
        try { port2?.close?.(); } catch {}
        return;
      }
      managerPort1 = port1;
      managerClient = client;
      currentGeneration = genKey;

      const myGen = genKey;
      const holder = createSubHolder();
      recentSub = holder;
      const rawSub = client.subscribe({
        type: 'host',
        key: { hostId: 'local' },
        field: 'recentThreads',
        listener: (payload) => {
          if (disposed || currentGeneration !== myGen) return;
          const entries = Array.isArray(payload)
            ? payload
            : (Array.isArray(payload?.threads)
                ? payload.threads
                : (Array.isArray(payload?.items)
                    ? payload.items
                    : (Array.isArray(payload?.recentThreads)
                        ? payload.recentThreads
                        : (Array.isArray(payload?.data) ? payload.data : []))));
          syncThreadRequests('recent', entries);
        },
      });
      bindSubHolder(holder, rawSub);
      subscribeTimeline(client);
      if (watchedManagerThreadId) subscribeThreadListState(watchedManagerThreadId);
    } catch {
      disposeHandle(client);
      try { port1?.close?.(); } catch {}
      try { port2?.close?.(); } catch {}
      teardownManagerConnection();
    }
  }

  function watchManagerThread(threadId) {
    const prevTid = watchedManagerThreadId;
    const nextTid = String(threadId || '').trim();
    if (nextTid !== prevTid) {
      managerKeysBySource.delete('thread');
    }
    watchedManagerThreadId = nextTid;
    if (managerClient && watchedManagerThreadId) {
      if (nextTid !== prevTid || !threadSub || threadSub.disposed) {
        subscribeThreadListState(watchedManagerThreadId);
      }
    } else {
      disposeSubHolder(threadSub);
      threadSub = null;
    }
    return { ok: true, connected: Boolean(managerClient), threadId: watchedManagerThreadId };
  }

  function getManagerStatus() {
    return {
      connected: Boolean(managerClient),
      timelineConnected: Boolean(timelineSub?.ready),
      generation: currentGeneration,
      activeRequestCount: activeServerRequests.size,
    };
  }

  function isRpcFactoryFn(fn) {
    if (typeof fn !== 'function') return false;
    try {
      const src = Function.prototype.toString.call(fn);
      return src.includes('messagePortReadOrigin') && src.includes('getRemoteMain');
    } catch {
      return false;
    }
  }

  function scanWebpackCache(req) {
    let appServices = null;
    let appServerManagers = null;
    let rpcFactory = null;
    let mods = [];
    try {
      mods = Object.values(req?.c || {});
    } catch {
      return { appServices: null, appServerManagers: null, rpcFactory: null };
    }
    for (const mod of mods) {
      let ex;
      try { ex = mod?.exports; } catch { continue; }
      if (!ex) continue;
      if ((!appServices || !appServerManagers) && typeof ex === 'object') {
        try {
          const svc = ex.appServices || ex.default?.appServices || null;
          if (!appServices && svc && typeof svc === 'object') appServices = svc;
          const mgrs = svc?.appServerManagers;
          if (!appServerManagers && mgrs && typeof mgrs.subscribe === 'function') appServerManagers = mgrs;
        } catch {}
      }
      if (!rpcFactory) {
        if (isRpcFactoryFn(ex)) {
          rpcFactory = ex;
        } else if (typeof ex === 'object') {
          let keys = [];
          try { keys = Object.keys(ex); } catch {}
          for (const k of keys) {
            try {
              const val = ex[k];
              if (isRpcFactoryFn(val)) {
                rpcFactory = val;
                break;
              }
            } catch {}
          }
          if (!rpcFactory) {
            try {
              if (isRpcFactoryFn(ex.default)) rpcFactory = ex.default;
            } catch {}
          }
        }
      }
      if (appServices && appServerManagers && rpcFactory) break;
    }
    return { appServices, appServerManagers, rpcFactory };
  }

  async function resolveProjectsService() {
    if (appServicesRef?.projects && typeof appServicesRef.projects.createLocal === 'function') {
      return appServicesRef.projects;
    }
    const req = await findWebpackRequire();
    if (disposed || !req) return null;
    const { appServices } = scanWebpackCache(req);
    if (appServices) appServicesRef = appServices;
    const svc = appServicesRef?.projects || null;
    return svc && typeof svc.createLocal === 'function' ? svc : null;
  }

  async function createLocalProject({ name = '', sources = [], timeoutMs = 60000 } = {}) {
    if (disposed) return { ok: false, error: 'tap_disposed' };
    const cleanName = String(name || '').trim();
    const cleanSources = Array.isArray(sources) ? sources.map((s) => String(s || '').trim()).filter(Boolean) : [];
    if (!cleanName || cleanSources.length === 0) return { ok: false, error: 'invalid_project_params' };
    const svc = await resolveProjectsService();
    if (!svc) return { ok: false, unsupported: true };
    const ms = Math.max(5000, Math.min(90000, Number(timeoutMs) || 60000));
    let timer = null;
    try {
      const created = await Promise.race([
        svc.createLocal({
          appearance: null,
          initializeDefaultWorkspaceGitRepository: false,
          name: cleanName,
          setActive: false,
          sources: cleanSources,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('project_consent_timeout'), { code: 'project_consent_timeout' })), ms);
        }),
      ]);
      if (created === null || created === undefined) {
        return { ok: false, canceled: true, error: 'project_creation_canceled' };
      }
      const legacyProjectId = String(created?.projectId || created?.id || '').trim();
      scheduleSidebarProjectsCheck();
      return { ok: true, legacyProjectId, result: created };
    } catch (err) {
      if (err?.code === 'project_consent_timeout') return { ok: false, timeout: true, error: 'project_consent_timeout' };
      return { ok: false, error: err?.code || err?.message || 'create_local_project_failed' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function findWebpackRequire() {
    const doc = window.document;
    if (doc && typeof doc.querySelectorAll === 'function') {
      let scripts = [];
      try {
        scripts = Array.from(doc.querySelectorAll('script[type="module"][src]'));
      } catch {
        scripts = [];
      }
      for (const el of scripts) {
        const src = typeof el?.src === 'string' && el.src
          ? el.src
          : (typeof el?.getAttribute === 'function' ? String(el.getAttribute('src') || '') : '');
        if (!src) continue;
        try {
          const mod = await import(src);
          if (mod && typeof mod.__webpack_require__ === 'function') return mod.__webpack_require__;
        } catch {}
      }
    }
    if (typeof window.__webpack_require__ === 'function') return window.__webpack_require__;
    return null;
  }

  async function startManagerBridge() {
    try {
      const req = await findWebpackRequire();
      if (disposed || !req) return;
      const { appServices, appServerManagers, rpcFactory } = scanWebpackCache(req);
      if (appServices) appServicesRef = appServices;
      if (disposed || !appServerManagers || !rpcFactory) return;
      const handleManagerInfo = (info) => {
        if (disposed || !info || info.status !== 'ready') return;
        const rawGen = info.directPortGeneration;
        const genKey = rawGen !== undefined && rawGen !== null ? String(rawGen).trim() : '';
        if (!genKey || genKey === currentGeneration) return;
        connectManagerPort(rawGen, rpcFactory);
      };
      appManagersSub = appServerManagers.subscribe('local', handleManagerInfo);
      if (!disposed && !managerClient && typeof appServerManagers.get === 'function') {
        try {
          handleManagerInfo(appServerManagers.get('local'));
        } catch {}
      }
    } catch {}
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try { window.removeEventListener('message', onWindowMessage); } catch {}
    try { window.removeEventListener('popstate', scheduleActiveThreadCheck); } catch {}
    try { window.removeEventListener('hashchange', scheduleActiveThreadCheck); } catch {}
    try { window.removeEventListener('focus', scheduleActiveThreadCheck); } catch {}
    try {
      if (window.document && typeof window.document.removeEventListener === 'function') {
        window.document.removeEventListener('click', scheduleActiveThreadCheck, true);
        window.document.removeEventListener('keydown', scheduleActiveThreadCheck, true);
        window.document.removeEventListener('visibilitychange', scheduleActiveThreadCheck);
      }
    } catch {}
    if (activePollTimer && typeof clearInterval === 'function') { clearInterval(activePollTimer); activePollTimer = null; }
    if (sidebarDebounceTimer) { clearTimeout(sidebarDebounceTimer); sidebarDebounceTimer = null; }
    if (sidebarObserver) { try { sidebarObserver.disconnect(); } catch {} sidebarObserver = null; }
    sidebarObserverTarget = null;
    for (const t of activeCheckTimers) clearTimeout(t);
    activeCheckTimers = [];
    for (const [id, entry] of pendingRpc) {
      clearTimeout(entry.timer);
      try { entry.reject(Object.assign(new Error('tap_disposed'), { code: 'tap_disposed' })); } catch {}
      pendingRpc.delete(id);
    }
    appServicesRef = null;
    const mgrSub = appManagersSub;
    appManagersSub = null;
    disposeHandle(mgrSub);
    teardownManagerConnection();
    managerRequestsByKey.clear();
    managerKeysBySource.clear();
    watchedManagerThreadId = '';
    activeServerRequests.clear();
    try {
      if (window.__agyCodexTap === api) delete window.__agyCodexTap;
    } catch {}
  }

  const api = {
    version: TAP_VERSION,
    ownerId: TAP_OWNER_ID,
    get disposed() { return disposed; },
    isDisposed: () => disposed,
    rpc,
    respondServerRequest,
    syncPersistedAtom,
    notifyPinnedThreadsUpdated,
    openThreadInDesktop,
    watchManagerThread,
    getManagerStatus,
    createLocalProject,
    inspectSidebarProjects,
    setSidebarProjectState,
    inspectDesktopUi,
    dispose,
  };

  Object.defineProperty(window, '__agyCodexTap', {
    value: api,
    configurable: true,
    enumerable: false,
    writable: true,
  });

  const initialUi = inspectDesktopUi();
  lastEmittedActiveThreadId = String(initialUi?.activeThreadId || '');
  lastSidebarProjectsSig = sidebarProjectsSig(initialUi?.sidebarProjects);
  const servicesReady = startManagerBridge();

  return {
    ok: true,
    version: TAP_VERSION,
    hasBridge: Boolean(window.electronBridge && typeof window.electronBridge.sendMessageFromView === 'function'),
    ui: initialUi,
  };
})();`;
}
