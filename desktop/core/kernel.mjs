/**
 * MagaKernel — Unified Single-Observer Scheduler & Two-Phase Frame Coordinator.
 *
 * Replaces ad-hoc observers and timers across Studio modules with:
 * 1. One root MutationObserver on document.body with O(1) data-maga-own filtering.
 * 2. Dirty-topic classification (`composer`, `stream`, `sidebar`, `overview`, `subagent`, `settings`, `route`, `metrics`, `prefs`, `all`).
 * 3. Single shared FrameSnapshot read-once per frame.
 * 4. Strict Two-Phase Read -> Write execution per frame + finally docObs.takeRecords().
 */
import {
  isOwnMutation, OWN_ATTR, OWN_HOST_IDS, disposeRowFlexCache, bindEvent, findOne, nearest, readAttr, unbindEvent,
  ATTR_ARIA_DISABLED, ATTR_ARIA_EXPANDED, ATTR_ARIA_HIDDEN, ATTR_ARIA_LABEL, ATTR_INDEX, ATTR_SPLIT_TRANSITION,
  ATTR_SUBTEXT, ATTR_TESTID, EVENT_OVERVIEW_RENDERED, EVENT_ROUTE_CHANGE, SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION,
  SEL_CUSTOMIZATIONS_SEARCH, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX, SEL_OVERVIEW_PANEL, SEL_SETTINGS_SIDEBAR,
  SEL_SUBAGENT_TAB_COMPOSER, SEL_SUBAGENT_TAB_CONVERSATION,
} from './dom.mjs';
import { hasDocument, hasWindow, isArray, isCallable, isRecord } from './env.mjs';
import { captureFrameSnapshot } from './snapshot.mjs';

const KEY_AUX_PANE_SPLIT = 'aux-pane-split';
const SEL_INPUT_CANCEL_BUTTON = '[data-testid="input-cancel-button"]';

const CLASS_WATCH_SEL =
  '[id="antigravity.agentSidePanelInputBox"], [data-testid="tool-group-collapsible"], [data-testid="worked-for-collapsible"], [data-testid="progress-updates-collapsible"], [data-testid="ephemeral-tool-status"]';
const EDITOR_SEL = '[contenteditable="true"], [data-lexical-editor="true"], textarea, input';
const COMPOSER_CHROME_SEL = '.agy-composer-footer, [data-testid="input-cancel-button"]';
const PORTAL_NOISE_SEL = '[role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-base-ui-focus-guard], [data-base-ui-portal], [data-floating-ui-focus-guard], [data-radix-focus-guard], span[aria-owns]';
const SPLIT_TRANSITION_SEL = SEL_AUX_PANE_SPLIT_SPLIT_TRANSITION;
const TOPIC_SCAN_RULES = [
  ['.agy-composer-footer, [data-testid="agent-input-box"], [id="antigravity.agentSidePanelInputBox"], [data-testid="input-cancel-button"]', null, ['composer', 'stream', 'subagent']],
  ['[data-testid="overview-panel"], [data-testid="toggle-overview-panel"]', SEL_OVERVIEW_PANEL, ['overview', 'settings', 'subagent']],
  ['[data-testid="aux-pane-split"], [data-testid="subagent-tab-composer"], [data-testid="subagent-tab-conversation"], [data-testid="toggle-aux-sidebar"]', '[data-testid="aux-pane-split"], [data-testid="subagent-tab-composer"], [data-testid="subagent-tab-conversation"]', ['subagent', 'composer', 'stream']],
  ['[data-testid="settings-sidebar"], [role="dialog"], #ag-claude-ux-settings-nav, #ag-claude-ux-settings-panel', '[data-testid="settings-sidebar"], [role="dialog"], #ag-claude-ux-settings-panel', ['settings']],
  ['[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="agent-response"], [data-testid="step-plan"]', '[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="step-plan"]', ['stream']],
  ['aside, [data-testid="sidebar"], .bg-sidebar, [data-testid="conversation-list-sidebar"]', '[data-testid="conversation-list-sidebar"], [data-testid="sidebar"]', ['sidebar']],
  [SEL_CUSTOMIZATIONS_SEARCH, null, ['route']],
];

export const getActiveSplitTransitionEl = () => hasDocument() ? findOne(document, SPLIT_TRANSITION_SEL) || null : null;

export function createSplitSettleScheduler(onSettle, isDisposed) {
  let timer = 0, el = null, handler = null, retries = 0;
  const clear = () => {
    if (timer) { clearTimeout(timer); timer = 0; }
    if (el && handler) unbindEvent(el, 'transitionend', handler);
    el = null; handler = null; retries = 0;
  };
  const schedule = (target = getActiveSplitTransitionEl(), delay = 180, reset = false) => {
    if (isDisposed()) return;
    if (reset) retries = 0;
    if (target && el !== target) {
      if (el && handler) unbindEvent(el, 'transitionend', handler);
      el = target;
      handler = (ev) => {
        const t = ev?.target;
        if ((t && t !== target && t.parentElement !== target) || (ev?.propertyName && ev.propertyName !== 'width' && ev.propertyName !== 'flex-basis')) return;
        schedule(target, 32);
      };
      bindEvent(target, 'transitionend', handler);
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = 0;
      if (isDisposed()) return;
      const cur = getActiveSplitTransitionEl();
      if (cur && retries < 4) { retries += 1; schedule(cur, 160); return; }
      clear();
      onSettle();
    }, delay);
  };
  return { schedule, clear };
}

export function createMagaKernel({ onMutations, syncTheme, ownFallbackSel = '', minStreamSyncGapMs = 120, fallbackPollMs = 15000 } = {}) {
  const features = [], immediateMutationHandlers = [], dirtyTopics = new Set();
  let disposed = false, started = false, rafId = 0;
  let flushing = false, deferredUrgent = false;
  let throttleTimer = 0, fallbackTimer = 0, lastSyncTs = 0;
  let pendingUrgent = false, bodyReadyCleanup = null, docObs = null;
  const stats = { flushCount: 0, lastFlushMs: 0, maxFlushMs: 0, totalFlushMs: 0, lastTopics: [], observerCount: 0 };

  function hasUrgentTopic(topics, subagentStreamOnly = false) {
    return (
      topics.has('composer') || topics.has('overview') || topics.has('settings') || topics.has('route') ||
      (topics.has('subagent') && !subagentStreamOnly)
    );
  }

  function hasChromeMut(added, removed) {
    for (const list of [added, removed]) {
      for (let i = 0, n = Math.min(list.length, 6); i < n; i++) {
        const el = list[i];
        if (el?.nodeType === 1 && (el.matches?.(COMPOSER_CHROME_SEL) || findOne(el, COMPOSER_CHROME_SEL))) return true;
      }
    }
    return false;
  }

  function scanNodeForTopics(el, topics) {
    if (!el || el.nodeType !== 1) return false;
    let matched = false;
    for (let i = 0; i < TOPIC_SCAN_RULES.length; i++) {
      const [mSel, qSel, list] = TOPIC_SCAN_RULES[i];
      if (el.matches?.(mSel) || el.querySelector?.(qSel || mSel)) {
        for (let j = 0; j < list.length; j++) topics.add(list[j]);
        matched = true;
      }
    }
    return matched;
  }

  function scanNodesForTopics(added, removed, topics) {
    let matched = false;
    for (const list of [added, removed]) {
      for (let i = 0, n = Math.min(list.length, 6); i < n; i++) { if (scanNodeForTopics(list[i], topics)) matched = true; }
    }
    return matched;
  }

  function isPurePortalNoise(added, removed) {
    let sawElem = false;
    for (const list of [added, removed]) {
      for (let i = 0; i < list.length; i++) {
        if (list[i]?.nodeType === 1) { sawElem = true; if (!list[i].matches?.(PORTAL_NOISE_SEL)) return false; }
      }
    }
    return sawElem;
  }

  function classifyMutation(m, topics) {
    if (m.type === 'attributes') {
      const t = m.target;
      if (m.attributeName === 'class') {
        if (!nearest(t, CLASS_WATCH_SEL) || (nearest(t, EDITOR_SEL) && !t.matches?.(CLASS_WATCH_SEL))) return null;
        if (nearest(t, SEL_ID_ANTIGRAVITY_AGENT_SIDE_PANEL_INPUT_BOX)) {
          topics.add('composer');
          if (nearest(t, SEL_INPUT_CANCEL_BUTTON)) topics.add('stream');
          return false;
        }
        topics.add('stream');
        return false;
      }
      const tid = readAttr(t, ATTR_TESTID) || '';
      if (m.attributeName === ATTR_SPLIT_TRANSITION) {
        if (tid !== KEY_AUX_PANE_SPLIT) return null;
        topics.add('subagent');
        topics.add('overview');
        topics.add('composer');
        topics.add('stream');
        return true;
      }
      if (tid === 'toggle-overview-panel' || tid === 'overview-panel') {
        topics.add('overview');
        topics.add('subagent');
        topics.add('settings');
        return true;
      }
      if (tid === 'toggle-aux-sidebar' || tid === KEY_AUX_PANE_SPLIT) {
        topics.add('subagent');
        topics.add('overview');
        topics.add('composer');
        return true;
      }
      if (nearest(t, '.agy-composer-footer, [data-testid="agent-input-box"], [id="antigravity.agentSidePanelInputBox"]')) {
        if (nearest(t, EDITOR_SEL)) return null;
        topics.add('composer');
        if (tid === 'input-cancel-button' || nearest(t, SEL_INPUT_CANCEL_BUTTON)) topics.add('stream');
        return true;
      }
      if (nearest(t, SEL_SETTINGS_SIDEBAR)) { topics.add('settings'); return true; }
      if (nearest(t, PORTAL_NOISE_SEL)) return null;
      topics.add('stream');
      return false;
    }
    const t = m.target && (m.target.nodeType === 1 ? m.target : m.target.parentElement);
    const added = m.addedNodes || [], removed = m.removedNodes || [];
    let urgent = false, subagentStreamOnly = false;
    if (t && t.closest) {
      if (nearest(t, SEL_SUBAGENT_TAB_COMPOSER)) {
        if (nearest(t, EDITOR_SEL) && !hasChromeMut(added, removed)) return null;
        topics.add('subagent');
        topics.add('composer');
        urgent = true;
      } else if (nearest(t, SEL_SUBAGENT_TAB_CONVERSATION)) {
        topics.add('subagent');
        topics.add('stream');
        subagentStreamOnly = true;
      } else if (nearest(t, '.agy-composer-footer, [data-testid="agent-input-box"], [id="antigravity.agentSidePanelInputBox"]')) {
        if (nearest(t, EDITOR_SEL) && !hasChromeMut(added, removed)) return null;
        topics.add('composer');
        if (nearest(t, SEL_INPUT_CANCEL_BUTTON)) topics.add('stream');
        urgent = true;
      } else if (nearest(t, '[data-testid="overview-panel"], [data-testid="overview-panel-host"], [data-testid="toggle-overview-panel"]')) {
        topics.add('overview');
        topics.add('settings');
        topics.add('subagent');
        urgent = true;
      } else if (nearest(t, '[data-testid="aux-pane-split"], [data-testid="toggle-aux-sidebar"]')) {
        topics.add('subagent');
        topics.add('composer');
        urgent = true;
      } else if (nearest(t, '[data-testid="settings-sidebar"], [role="dialog"]')) { topics.add('settings'); urgent = true; } else if (nearest(t, '[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="agent-response"], [data-testid="planner-response-text"]')) {
        topics.add('stream');
      } else if (nearest(t, 'aside, [data-testid="sidebar"], .bg-sidebar')) { topics.add('sidebar'); } else if (nearest(t, PORTAL_NOISE_SEL)) {
        return scanNodesForTopics(added, removed, topics) ? hasUrgentTopic(topics) : null;
      } else {
        if (scanNodesForTopics(added, removed, topics)) return hasUrgentTopic(topics);
        const isRoot = (hasDocument() && m.target === document.body) || m.target?.id === 'root';
        if (!isRoot || isPurePortalNoise(added, removed)) return null;
        topics.add('all');
        return false;
      }
    } else {
      if (scanNodesForTopics(added, removed, topics)) return hasUrgentTopic(topics);
      topics.add('all');
      return false;
    }
    scanNodesForTopics(added, removed, topics);
    return urgent || hasUrgentTopic(topics, subagentStreamOnly);
  }

  function collectExternalTopics(mutations, topicsOut) {
    const externalMuts = [];
    let urgent = pendingUrgent, hasExternal = false, splitEdge = false;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (m.type === 'characterData' || ['title', 'placeholder', ATTR_ARIA_LABEL, 'style', ATTR_SUBTEXT,
        ATTR_INDEX, 'disabled', ATTR_ARIA_DISABLED, 'data-theme', 'data-agy-theme', 'data-newux-theme'].includes(m.attributeName)) continue;
      if (isOwnMutation(m, ownFallbackSel)) continue;
      if (
        m.type === 'attributes' && m.attributeName === ATTR_SPLIT_TRANSITION &&
        readAttr(m.target, ATTR_TESTID) === KEY_AUX_PANE_SPLIT
      ) { splitEdge = true; }
      const res = classifyMutation(m, topicsOut);
      if (res === null) continue;
      hasExternal = true;
      externalMuts.push(m);
      if (res) urgent = true;
    }
    return { hasExternal, externalMuts, urgent, splitEdge };
  }

  function scheduleFlush(urgent = false, forceEdge = false) {
    if (disposed || !started || (hasDocument() && document.hidden)) return;
    if (flushing) { if (urgent) deferredUrgent = true; return; }
    const splitCoalesce = !forceEdge && Boolean(getActiveSplitTransitionEl()) && !dirtyTopics.has('route') && !dirtyTopics.has('settings') && !dirtyTopics.has('all');
    if (urgent && !splitCoalesce) {
      pendingUrgent = true;
      if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = 0; }
      if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; flush(); });
      return;
    }
    if (rafId || throttleTimer) return;
    const gap = splitCoalesce ? Math.max(minStreamSyncGapMs, 240) : minStreamSyncGapMs;
    const wait = gap - (Date.now() - lastSyncTs);
    if (wait > 0 || splitCoalesce) {
      throttleTimer = setTimeout(() => {
        throttleTimer = 0;
        if (!disposed && !rafId) rafId = requestAnimationFrame(() => { rafId = 0; flush(); });
      }, wait > 0 ? wait : gap);
      return;
    }
    rafId = requestAnimationFrame(() => { rafId = 0; flush(); });
  }

  function markDirty(topicOrList = 'all', urgent = false) {
    if (disposed) return;
    if (isArray(topicOrList)) { for (const t of topicOrList) dirtyTopics.add(t); } else { dirtyTopics.add(topicOrList); }
    if (started) scheduleFlush(urgent);
  }

  function flush(forceAll = false) {
    if (disposed) return;
    if (hasDocument() && document.hidden) return;
    flushing = true;
    deferredUrgent = false;
    let t0 = 0, topicsToRun = null;
    try {
      const pending = docObs?.takeRecords?.();
      if (pending?.length) {
        deliverRecords(pending);
        const { externalMuts } = collectExternalTopics(pending, dirtyTopics);
        if (immediateMutationHandlers.length && externalMuts.length) {
          for (let i = 0; i < immediateMutationHandlers.length; i++) {
            try { immediateMutationHandlers[i](externalMuts); } catch {}
          }
          docObs?.takeRecords?.();
        }
      }
      topicsToRun = forceAll ? new Set(['all']) : new Set(dirtyTopics);
      dirtyTopics.clear();
      pendingUrgent = false;
      if (topicsToRun.size === 0) return;
      t0 = typeof performance !== 'undefined' && isCallable(performance.now) ? performance.now() : Date.now();
      lastSyncTs = Date.now();
      const activeFeatures = [], runAll = topicsToRun.has('all');
      for (const f of features) {
        if (runAll || f.topicSet.has('all')) { activeFeatures.push(f); continue; }
        for (const t of topicsToRun) { if (f.topicSet.has(t)) { activeFeatures.push(f); break; } }
      }
      const snapshot = captureFrameSnapshot(topicsToRun);
      // Phase 1: Read-only measurements & plan preparation
      const plans = new Array(activeFeatures.length);
      for (let i = 0; i < activeFeatures.length; i++) {
        const f = activeFeatures[i];
        try { plans[i] = isCallable(f.read) ? f.read(snapshot) : undefined; } catch (err) {
          console.warn(`[agy-studio/${f.id}] read failed:`, err);
        }
      }
      // Phase 2: Idempotent DOM writes
      for (let i = 0; i < activeFeatures.length; i++) {
        const f = activeFeatures[i];
        try {
          if (isCallable(f.write)) { f.write(snapshot, plans[i]); } else if (isCallable(f.sync)) { f.sync(snapshot); }
        } catch (err) { console.warn(`[agy-studio/${f.id}] write failed:`, err); }
      }
    } finally {
      docObs?.takeRecords?.();
      const needFollowUp = dirtyTopics.size > 0;
      const followUrgent = deferredUrgent;
      flushing = false;
      deferredUrgent = false;
      if (needFollowUp && !disposed && started) scheduleFlush(followUrgent);
    }
    if (!topicsToRun || topicsToRun.size === 0) return;
    const dt = (typeof performance !== 'undefined' && isCallable(performance.now) ? performance.now() : Date.now()) - t0;
    stats.flushCount += 1;
    stats.lastFlushMs = Math.round(dt * 100) / 100;
    if (stats.lastFlushMs > stats.maxFlushMs) stats.maxFlushMs = stats.lastFlushMs;
    stats.totalFlushMs += dt;
    stats.lastTopics = Array.from(topicsToRun);
  }

  function register(feature) {
    if (!isRecord(feature)) return;
    const entry = {
      id: feature.id || `feature_${features.length}`,
      topicSet: new Set(isArray(feature.topics) && feature.topics.length ? feature.topics : ['all']),
      mount: feature.mount, read: feature.read, write: feature.write, sync: feature.sync,
      dispose: feature.dispose,
    };
    features.push(entry);
    if (started && isCallable(entry.mount)) {
      try { entry.mount({ markDirty, kernel: api }); } catch (err) {
        console.warn(`[agy-studio/${entry.id}] mount failed:`, err);
      }
    }
  }

  const onVisibleSync = () => { if (hasDocument() && !document.hidden) { markDirty(['all'], true); } };
  const onNavSync = () => markDirty(['route', 'composer', 'subagent', 'overview', 'settings'], true);
  const winListeners = [
    ['storage', onNavSync], ['popstate', onNavSync], [EVENT_ROUTE_CHANGE, onNavSync],
    [EVENT_OVERVIEW_RENDERED, () => markDirty(['overview'], true)],
  ];

  // Share the body observer with narrow attribute subscriptions. Observing style
  // on the entire host tree would turn every animation into a layout update.
  const targets = new Map();
  function observeTarget(node, options, notify) {
    if (disposed || !node) return () => {};
    const subscription = { options, notify };
    targets.set(node, subscription);
    docObs?.observe(node, options);
    return () => {
      if (targets.get(node) !== subscription) return;
      targets.delete(node);
      if (!docObs || disposed) return;
      // MutationObserver has no unobserve(target). Re-arm the remaining roots.
      const pending = docObs.takeRecords();
      docObs.disconnect();
      bindBodyObserver();
      if (pending.length) { onMutations?.(pending); markDirty('all'); }
    };
  }

  function deliverRecords(records) {
    if (syncTheme && records.some(({ target, type }) =>
      type === 'attributes' && (target === document.body || target === document.documentElement))) syncTheme();
    for (const [node, { options, notify }] of targets) {
      const relevant = records.filter((m) =>
        (m.type === 'attributes' ? options.attributeFilter.includes(m.attributeName) : options[m.type]) &&
        (node === m.target || node.contains(m.target)));
      if (relevant.length) notify(relevant);
    }
    onMutations?.(records);
  }

  function bindBodyObserver() {
    if (disposed || !docObs || !hasDocument() || !document.body) return false;
    docObs.observe(document.body, {
      childList: true, subtree: true, attributes: true, characterData: Boolean(onMutations),
      attributeFilter: ['data-agy-theme', 'data-newux-theme', 'title', 'placeholder', ATTR_ARIA_LABEL, ATTR_ARIA_EXPANDED, 'aria-pressed', 'hidden', ATTR_ARIA_HIDDEN, 'class', ATTR_SPLIT_TRANSITION],
    });
    if (syncTheme) docObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    for (const [node, { options }] of targets) docObs.observe(node, options);
    stats.observerCount = 1;
    return true;
  }

  function registerImmediateMutationHandler(fn) {
    if (!isCallable(fn)) return () => {};
    immediateMutationHandlers.push(fn);
    return () => { const idx = immediateMutationHandlers.indexOf(fn); if (idx !== -1) immediateMutationHandlers.splice(idx, 1); };
  }

  function start() {
    if (disposed || started) return api;
    started = true;
    for (const f of features) {
      if (isCallable(f.mount)) {
        try { f.mount({ markDirty, kernel: api }); } catch (err) { console.warn(`[agy-studio/${f.id}] mount failed:`, err); }
      }
    }
    if (typeof MutationObserver === 'function') {
      let onReady;
      docObs = new MutationObserver((mutations) => {
        if (disposed) return;
        if (bodyReadyCleanup) { if (document.body) onReady(); return; }
        // Translation needs text and form labels even when layout classification skips them.
        deliverRecords(mutations);
        const mutTopics = new Set();
        const { hasExternal, externalMuts, urgent, splitEdge } = collectExternalTopics(mutations, mutTopics);
        docObs?.takeRecords?.();
        if (!hasExternal) return;
        if (immediateMutationHandlers.length && externalMuts.length) {
          for (let i = 0; i < immediateMutationHandlers.length; i++) {
            try { immediateMutationHandlers[i](externalMuts); } catch {}
          }
          docObs?.takeRecords?.();
        }
        for (const t of mutTopics) dirtyTopics.add(t);
        scheduleFlush(urgent, splitEdge);
      });

      if (!bindBodyObserver() && hasWindow() && hasDocument()) {
        onReady = () => {
          if (!document.body || disposed || !bodyReadyCleanup) return;
          docObs.disconnect();
          bodyReadyCleanup();
          bodyReadyCleanup = null;
          bindBodyObserver();
          markDirty('all', true);
        };
        bindEvent(window, 'DOMContentLoaded', onReady, { once: true });
        bodyReadyCleanup = () => unbindEvent(window, 'DOMContentLoaded', onReady);
        if (document.documentElement) docObs.observe(document.documentElement, { childList: true });
      }
    }
    fallbackTimer = setInterval(() => {
      if (disposed || (hasDocument() && document.hidden)) return;
      if (Date.now() - lastSyncTs >= 10000) { markDirty(['composer', 'route'], false); }
    }, fallbackPollMs);
    if (isCallable(fallbackTimer?.unref)) fallbackTimer.unref();
    if (hasWindow()) { for (const [ev, fn] of winListeners) bindEvent(window, ev, fn); }
    if (hasDocument()) { bindEvent(document, 'visibilitychange', onVisibleSync); }
    flush(true);
    return api;
  }

  function getStats() {
    return {
      started, disposed, features: features.map((f) => f.id), featureCount: features.length,
      flushCount: stats.flushCount, lastFlushMs: stats.lastFlushMs, maxFlushMs: stats.maxFlushMs,
      avgFlushMs: stats.flushCount > 0 ? Math.round((stats.totalFlushMs / stats.flushCount) * 100) / 100 : 0,
      lastTopics: stats.lastTopics.slice(), observerCount: docObs ? stats.observerCount : 0, ownAttr: OWN_ATTR,
      ownHostIdCount: OWN_HOST_IDS.size,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = 0; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = 0; }
    bodyReadyCleanup?.();
    bodyReadyCleanup = null;
    if (hasWindow()) { for (const [ev, fn] of winListeners) unbindEvent(window, ev, fn); }
    if (hasDocument()) { unbindEvent(document, 'visibilitychange', onVisibleSync); }
    docObs?.disconnect?.();
    targets.clear();
    stats.observerCount = 0;
    for (let i = features.length - 1; i >= 0; i--) { try { features[i].dispose?.(); } catch {} }
    features.length = 0;
    immediateMutationHandlers.length = 0;
    dirtyTopics.clear();
    disposeRowFlexCache();
  }

  const api = { register, observeTarget, registerImmediateMutationHandler, start, markDirty, flush, getStats, dispose };
  return api;
}
