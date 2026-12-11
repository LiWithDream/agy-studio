/**
 * Shared DOM primitives & zero-churn O(1) mutation helpers for MAGA.
 * All Studio-managed nodes carry `data-maga-own="1"` so the root MutationObserver
 * ignores self-writes without expensive multi-selector `.closest()` traversals.
 */

export const OWN_ATTR = 'data-maga-own';

export const OWN_ROW1_PILL_IDS = new Set([
  'agy-autonomy-pill',
]);

export const OWN_FOOTER_PILL_IDS = new Set([
  'ag-claude-ctx-ring',
  'ag-live-metrics-pill',
  'agy-main-subagent-pill',
  ...OWN_ROW1_PILL_IDS,
]);

export const OWN_HOST_IDS = new Set([
  'agy-capsule-picker-host',
  'agy-autonomy-pill',
  'agy-autonomy-menu',
  'agy-main-subagent-pill',
  'agy-subagent-menu',
  // Legacy Row-1 pill IDs retained temporarily in OWN_HOST_IDS for hot-reload cleanup window safety
  'agy-resume-pill',
  'agy-opus-gate-pill',
  'agy-opus-gate-menu',
  'agy-auto-compact-pill',
  'agy-anchors-pill',
  'agy-anchors-menu',
  'agy-handoff-lineage-bar',
  'agy-step-plan-bar',
  'agy-ov-usage-card',
  'agy-ov-digest-card',
  'agy-pd-usage-slot',
  'agy-pd-usage-card',
  'agy-pd-hero-usage',
  'agy-conv-project-bar',
  'agy-conv-project-menu',
  'agy-wt-menu',
  'agy-usage-tooltip',
  'agy-maga-settings-trigger',
  'agy-maga-settings-drawer',
  'agy-maga-settings-root',
  'agy-appearance-bg',
  'agy-appearance-bg-img',
  'agy-appearance-bg-scrim',
  'ag-claude-projects-nav-btn',
  'ag-claude-projects-view',
  'ag-claude-project-modal',
  'ag-claude-ov-sections',
  'ag-claude-recent-section',
  'ag-claude-sidebar-projects',
  'ag-sbp-sort-menu',
  'ag-recent-row-menu',
  'ag-project-action-menu',
  'ag-claude-ctx-ring',
  'ag-claude-quota-popover',
  'ag-live-metrics-pill',
  'ag-live-metrics-tooltip',
  'ag-claude-ux-settings-nav',
  'ag-claude-ux-settings-panel',
]);

const OWN_HELPER_CLASSES = ['ag-elapsed-timer', 'ag-orbit-dots', 'ag-collapse-ghost', 'ag-claude-folder-badges'];

export function markOwn(el) {
  if (el && el.nodeType === 1 && el.getAttribute?.(OWN_ATTR) !== '1') {
    el.setAttribute(OWN_ATTR, '1');
  }
  return el;
}

export function isOwnNode(node, extraFallbackSel = '') {
  let cur = node && (node.nodeType === 1 ? node : node.parentElement);
  const body = typeof document !== 'undefined' ? document.body : null;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  while (cur && cur.nodeType === 1) {
    if (cur.hasAttribute?.(OWN_ATTR)) return true;
    if (cur.hasAttribute?.('data-agy-picker-host') || cur.hasAttribute?.('data-agy-sub-pill')) return true;
    if (cur.id && OWN_HOST_IDS.has(cur.id)) return true;
    const cn = cur.className;
    if (typeof cn === 'string' && cn.includes('ag-')) {
      const cls = cur.classList;
      if (cls) {
        for (let i = 0; i < OWN_HELPER_CLASSES.length; i++) {
          if (cls.contains(OWN_HELPER_CLASSES[i])) return true;
        }
      }
    }
    if (extraFallbackSel && cur.matches?.(extraFallbackSel)) return true;
    if (cur === body || cur === docEl) break;
    cur = cur.parentElement;
  }
  return false;
}

export function setLeafText(el, nextText) {
  if (!el) return false;
  const str = String(nextText ?? '');
  const first = el.firstChild;
  if (first && first.nodeType === 3 && el.childNodes && el.childNodes.length === 1) {
    if (first.nodeValue === str) return false;
    first.nodeValue = str;
    return true;
  }
  if (el.textContent === str) {
    if (!first && (!el.children || el.children.length === 0) && el.ownerDocument?.createTextNode && el.appendChild) {
      el.appendChild(el.ownerDocument.createTextNode(str));
    }
    return false;
  }
  if (!first && (!el.children || el.children.length === 0) && el.ownerDocument?.createTextNode && el.appendChild) {
    el.appendChild(el.ownerDocument.createTextNode(str));
    return true;
  }
  el.textContent = str;
  return true;
}

export function setAttr(el, name, val) {
  if (!el) return false;
  if (val == null) {
    if (el.hasAttribute?.(name)) {
      el.removeAttribute(name);
      return true;
    }
    return false;
  }
  const str = String(val);
  if (el.getAttribute?.(name) !== str) {
    el.setAttribute(name, str);
    return true;
  }
  return false;
}

export function setStyle(el, prop, val) {
  if (!el || !el.style) return false;
  const str = val == null ? '' : String(val);
  if (prop.startsWith('--') || prop.includes('-')) {
    if (el.style.getPropertyValue?.(prop) === str) return false;
    if (!str) el.style.removeProperty?.(prop);
    else el.style.setProperty?.(prop, str);
    return true;
  }
  if (el.style[prop] === str) return false;
  el.style[prop] = str;
  return true;
}

export function isVisibleFast(el) {
  if (!el || !el.isConnected) return false;
  if (el.hidden || el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  return el.offsetParent !== null;
}

const ROW_FLEX_CLEANUP_KEY = '__agyRowFlexResizeCleanup';
let rowFlexCache = new WeakMap();
let rowFlexResizeBound = false;
let rowFlexResizeHandler = null;

/**
 * Removes the shared `window` resize listener backing `isRowFlexParent` and clears
 * its memoization cache. Safe to call repeatedly or across hot-reinjections.
 */
export function disposeRowFlexCache() {
  rowFlexCache = new WeakMap();
  if (typeof window !== 'undefined') {
    if (rowFlexResizeHandler && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', rowFlexResizeHandler);
    }
    if (window[ROW_FLEX_CLEANUP_KEY] === disposeRowFlexCache) {
      delete window[ROW_FLEX_CLEANUP_KEY];
    }
  }
  rowFlexResizeHandler = null;
  rowFlexResizeBound = false;
}

/**
 * Checks whether `el` is a row-oriented flex container, memoizing `getComputedStyle`
 * results per element and clearing on `window` resize to prevent Phase-2 forced reflows.
 */
export function isRowFlexParent(el) {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
  if (!rowFlexResizeBound && typeof window.addEventListener === 'function') {
    if (typeof window[ROW_FLEX_CLEANUP_KEY] === 'function') {
      try {
        window[ROW_FLEX_CLEANUP_KEY]();
      } catch {}
    }
    rowFlexResizeBound = true;
    rowFlexResizeHandler = () => {
      rowFlexCache = new WeakMap();
    };
    window.addEventListener('resize', rowFlexResizeHandler, { passive: true });
    window[ROW_FLEX_CLEANUP_KEY] = disposeRowFlexCache;
  }
  if (rowFlexCache.has(el)) return rowFlexCache.get(el);
  let res = false;
  try {
    const cs = window.getComputedStyle(el);
    const disp = String(cs.display || '').toLowerCase();
    if (disp === 'flex' || disp === 'inline-flex') {
      res = String(cs.flexDirection || '').toLowerCase().startsWith('row');
    }
  } catch {
    res = false;
  }
  rowFlexCache.set(el, res);
  return res;
}
