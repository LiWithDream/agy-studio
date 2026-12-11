/**
 * Shared Pure-DOM & lifecycle primitives for Studio signal controllers, composer bars,
 * and Overview/Project cards (`studio/core/ui-helpers.mjs`).
 * Leaf core helper: imports only `./dom.mjs` and `../shared/dom-kit.mjs`.
 */
import { isRowFlexParent, setAttr } from './dom.mjs';
import { svgEl } from '../shared/dom-kit.mjs';

export function dispatchWindowCustomEvent(name, detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false;
  const EventCtor =
    typeof window.CustomEvent === 'function'
      ? window.CustomEvent
      : typeof CustomEvent === 'function'
        ? CustomEvent
        : null;
  if (!EventCtor) return false;
  try {
    window.dispatchEvent(new EventCtor(name, { detail }));
    return true;
  } catch {
    return false;
  }
}

export function bindWindowEvent(name, handler, opts) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  window.addEventListener(name, handler, opts);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener(name, handler, opts);
    }
  };
}

export function bindVisibilityChange(handler) {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return () => {};
  document.addEventListener('visibilitychange', handler);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', handler);
    }
  };
}

export function createSignalEmitter({ isDisposed, computeSig, onStateChange }) {
  let lastSig = '';
  const emit = (force = false, precomputedSig = null) => {
    if (isDisposed()) return;
    const sig = precomputedSig !== null ? precomputedSig : computeSig();
    if (!force && sig === lastSig) return;
    lastSig = sig;
    try {
      onStateChange?.();
    } catch {}
  };
  const syncSig = (sig, deferToFlush) => {
    if (deferToFlush) lastSig = sig;
    else emit(false, sig);
  };
  return { emit, syncSig };
}

export function setBoundedMapEntry(map, key, val, maxEntries = 120) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function mountComposerTopBar(bar, mainBox, { stackBeforeId = '' } = {}) {
  const parent = mainBox.parentElement;
  const useParent = Boolean(parent && parent !== document.documentElement && !isRowFlexParent(parent));
  setAttr(bar, 'data-agy-mount', useParent ? 'outside' : 'inside');
  if (useParent) {
    let anchor = mainBox;
    if (stackBeforeId) {
      const sibling = typeof document !== 'undefined' ? document.getElementById(stackBeforeId) : null;
      const sameParent = Boolean(sibling && sibling.parentElement === parent);
      setAttr(bar, 'data-agy-stacked', sameParent && !sibling.hidden ? '1' : '0');
      if (sameParent) anchor = sibling;
    }
    if (bar.parentElement !== parent || bar.nextElementSibling !== anchor) {
      parent.insertBefore(bar, anchor);
    }
  } else {
    if (stackBeforeId) setAttr(bar, 'data-agy-stacked', '0');
    if (bar.parentElement !== mainBox || bar !== mainBox.firstElementChild) {
      mainBox.insertBefore(bar, mainBox.firstChild);
    }
  }
}

export function isOverviewPanelOpen(snapshot = null) {
  if (snapshot) return Boolean(snapshot.overviewOpen);
  const panel = typeof document !== 'undefined' ? document.querySelector('[data-testid="overview-panel"]') : null;
  return Boolean(panel && !panel.hidden && panel.getAttribute('aria-hidden') !== 'true');
}

export function anchorOverviewCard(sections, cardEl, afterNode = null) {
  if (!sections || !cardEl) return;
  if (afterNode) {
    if (cardEl.parentElement !== sections || afterNode.nextElementSibling !== cardEl) {
      sections.insertBefore(cardEl, afterNode.nextSibling);
    }
  } else if (cardEl.parentElement !== sections) {
    sections.appendChild(cardEl);
  }
}

export function createUsageUiStateStore({ storageKey, studioPrefs, validPeriods }) {
  const getDefaultPeriod = () => {
    const p = studioPrefs?.get?.()?.overviewUsageDefaultPeriod;
    return validPeriods[p] ? p : 'day';
  };
  let state;
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) || '{}');
    state = {
      open: typeof parsed.open === 'boolean' ? parsed.open : true,
      period: validPeriods[parsed.period] ? parsed.period : getDefaultPeriod(),
      shift: 0,
      selectedBarIdx: null,
    };
  } catch {
    state = { open: true, period: getDefaultPeriod(), shift: 0, selectedBarIdx: null };
  }
  const save = () => {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ open: state.open, period: state.period }));
    } catch {}
  };
  return { state, save, getDefaultPeriod };
}

export function buildOverviewChevronSvg(open, doc) {
  return svgEl(
    'svg',
    {
      doc,
      className: 'ag-ov-chev',
      'data-open': open ? 'true' : 'false',
      width: '12',
      height: '12',
      viewBox: '0 0 12 12',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    svgEl('path', { doc, d: 'M4.5 2.5L8 6L4.5 9.5' })
  );
}

export function buildOverviewRefreshSvg(spinning, doc) {
  return svgEl(
    'svg',
    {
      doc,
      className: spinning ? 'ag-ov-spinning' : undefined,
      width: '12',
      height: '12',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    svgEl('path', { doc, d: 'M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.5v2.9h-2.9' })
  );
}

export async function copyTextToClipboard(text) {
  if (!text || !navigator?.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
