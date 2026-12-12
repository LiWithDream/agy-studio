/**
 * AGY Studio Remote PWA — Safe DOM Builders, Formatters & State Selectors
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { isSafeNonTurboPreset, isTurboPreset } from '../../shared/protocol.mjs';
export { isSafeNonTurboPreset, isTurboPreset };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DESKTOP_BREAKPOINT_PX = 960;
export const PANE_WIDTH_BOUNDS = {
  sidebar: { min: 200, max: 420, compactDefault: 236, wideDefault: 284, default: 264 },
  overview: { min: 240, max: 440, compactDefault: 264, wideDefault: 316, default: 296 },
  minCenter: 480,
};

export function getDefaultPaneWidth(kind, viewportWidth = 1280) {
  const b = kind === 'sidebar' ? PANE_WIDTH_BOUNDS.sidebar : PANE_WIDTH_BOUNDS.overview;
  const vw = Number(viewportWidth);
  if (Number.isFinite(vw) && vw > 0 && vw <= 1180) return b.compactDefault;
  if (Number.isFinite(vw) && vw >= 1481) return b.wideDefault;
  return b.default;
}

export function clampPaneWidth(
  kind,
  rawWidth,
  { viewportWidth = 1280, otherPaneWidth = 0, otherCollapsed = false } = {}
) {
  const b = kind === 'sidebar' ? PANE_WIDTH_BOUNDS.sidebar : PANE_WIDTH_BOUNDS.overview;
  const vw = Number(viewportWidth);
  const otherKind = kind === 'sidebar' ? 'overview' : 'sidebar';
  const effectiveOther = otherCollapsed
    ? 0
    : Number.isFinite(Number(otherPaneWidth)) && Number(otherPaneWidth) > 0
      ? Number(otherPaneWidth)
      : getDefaultPaneWidth(otherKind, vw);
  const viewportCap =
    Number.isFinite(vw) && vw > 0 ? Math.floor(vw - effectiveOther - PANE_WIDTH_BOUNDS.minCenter) : b.max;
  const maxAllowed = Math.max(b.min, Math.min(b.max, viewportCap));
  const fallback = getDefaultPaneWidth(kind, vw);
  const target = Number.isFinite(Number(rawWidth)) ? Math.round(Number(rawWidth)) : fallback;
  return {
    min: b.min,
    max: maxAllowed,
    value: Math.max(b.min, Math.min(maxAllowed, target)),
  };
}
const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null && v !== '') node.setAttribute(k, String(v));
  }
  return node;
}

const ICON_SHAPES = {
  sidebar: [
    ['rect', { x: '2', y: '2.75', width: '12', height: '10.5', rx: '2' }],
    ['line', { x1: '6.25', y1: '2.75', x2: '6.25', y2: '13.25' }],
  ],
  overview: [
    ['rect', { x: '2', y: '2.75', width: '12', height: '10.5', rx: '2' }],
    ['line', { x1: '9.75', y: '2.75', x2: '9.75', y2: '13.25' }],
  ],
  refresh: [
    ['path', { d: 'M13.2 8a5.2 5.2 0 1 1-1.45-3.6' }],
    ['polyline', { points: '13.4 2.4 13.4 5.6 10.2 5.6' }],
  ],
  more: [
    ['circle', { cx: '3.2', cy: '8', r: '1.3', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '8', cy: '8', r: '1.3', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '12.8', cy: '8', r: '1.3', fill: 'currentColor', stroke: 'none' }],
  ],
  doc: [
    ['path', { d: 'M4.25 2.25h5l3 3v8.5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1z' }],
    ['polyline', { points: '9.25 2.25 9.25 5.25 12.25 5.25' }],
    ['line', { x1: '5.5', y1: '8.5', x2: '10.5', y2: '8.5' }],
    ['line', { x1: '5.5', y1: '11.2', x2: '8.5', y2: '11.2' }],
  ],
  git: [
    ['circle', { cx: '5', cy: '3.75', r: '1.5' }],
    ['circle', { cx: '5', cy: '12.25', r: '1.5' }],
    ['circle', { cx: '11', cy: '6', r: '1.5' }],
    ['line', { x1: '5', y1: '5.25', x2: '5', y2: '10.75' }],
    ['path', { d: 'M11 7.5v1a2.5 2.5 0 0 1-2.5 2.5H5' }],
  ],
  arrowDown: [
    ['line', { x1: '8', y1: '2.75', x2: '8', y2: '12.5' }],
    ['polyline', { points: '4.25 8.75 8 12.75 11.75 8.75' }],
  ],
  folder: [
    ['path', { d: 'M2.25 4.25a1.25 1.25 0 0 1 1.25-1.25h2.9l1.35 1.5h4.75a1.25 1.25 0 0 1 1.25 1.25v6a1.25 1.25 0 0 1-1.25 1.25h-9a1.25 1.25 0 0 1-1.25-1.25v-7.5z' }],
  ],
  pin: [
    ['path', { d: 'M9.8 2.4l3.8 3.8-1.3 1.3-1-.3-2.5 2.5.4 1.8-1.1 1.1-2.5-2.5-2.8 2.8-.7-.7 2.8-2.8-2.5-2.5 1.1-1.1 1.8.4 2.5-2.5-.3-1 1.3-1.3z' }],
  ],
  compose: [
    ['path', { d: 'M8 2.75H3.5A1.5 1.5 0 0 0 2 4.25v8.25A1.5 1.5 0 0 0 3.5 14h8.25a1.5 1.5 0 0 0 1.5-1.5V8' }],
    ['path', { d: 'm6 10 2.4-.5 5.35-5.35a1.55 1.55 0 0 0-2.2-2.2L6.2 7.3 6 10Z' }],
  ],
  terminal: [
    ['polyline', { points: '3.25 4.75 6.75 8 3.25 11.25' }],
    ['line', { x1: '8.25', y1: '11.25', x2: '12.75', y2: '11.25' }],
  ],
  layers: [
    ['polygon', { points: '8 2.25 13.75 5.5 8 8.75 2.25 5.5 8 2.25' }],
    ['polyline', { points: '2.25 8.5 8 11.75 13.75 8.5' }],
    ['polyline', { points: '2.25 11.25 8 14.5 13.75 11.25' }],
  ],
  image: [
    ['rect', { x: '2.25', y: '3', width: '11.5', height: '10', rx: '2' }],
    ['circle', { cx: '6', cy: '6.25', r: '1.1', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M3.25 11.5l2.75-2.75 2.25 2.25 2-2 2.5 2.5' }],
  ],
  paperclip: [
    ['path', { d: 'M11.6 7.1l-4.5 4.5a2.4 2.4 0 0 1-3.4-3.4l5.2-5.2a1.6 1.6 0 0 1 2.25 2.25l-5.1 5.1a.8.8 0 0 1-1.15-1.15l4.4-4.4' }],
  ],
  camera: [
    ['path', { d: 'M2.25 5.75A1.5 1.5 0 0 1 3.75 4.25h1.5l1-1.5h3.5l1 1.5h1.5a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5v-6z' }],
    ['circle', { cx: '8', cy: '8.75', r: '2.25' }],
  ],
  back: [
    ['polyline', { points: '10.25 3.25 5.25 8 10.25 12.75', 'stroke-width': '2.1' }],
  ],
  swap: [
    ['polyline', { points: '10.5 3 13.5 5.75 10.5 8.5' }],
    ['line', { x1: '3', y1: '5.75', x2: '13.25', y2: '5.75' }],
    ['polyline', { points: '5.5 7.5 2.5 10.25 5.5 13' }],
    ['line', { x1: '13', y1: '10.25', x2: '2.75', y2: '10.25' }],
  ],
  clock: [
    ['circle', { cx: '8', cy: '8', r: '5.75' }],
    ['polyline', { points: '8 4.8 8 8.2 10.4 9.6' }],
  ],
  copy: [
    ['rect', { x: '5.25', y: '5.25', width: '8.25', height: '8.25', rx: '1.6' }],
    ['path', { d: 'M3.5 10.75H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6.25a1.5 1.5 0 0 1 1.5 1.5v.5' }],
  ],
  orchPrism: [
    ['polygon', { points: '8,1.5 14,8 8,14.5 2,8', 'stroke-width': '1.4', fill: 'currentColor', 'fill-opacity': '0.16' }],
    ['circle', { cx: '8', cy: '8', r: '2.1', fill: 'currentColor', stroke: 'none' }],
  ],
  chevronDown: [
    ['path', { d: 'M4.2 6.2L8 10l3.8-3.8', 'stroke-width': '1.6' }],
  ],
};

const SETTINGS_ICONS_24 = {
  appearance: ['M4 6h16M4 12h16M4 18h16', [9, 6, 2], [15, 12, 2], [11, 18, 2]],
  notifications: ['M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0'],
  session: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4'],
  native: ['M8.5 2h7A2.5 2.5 0 0 1 18 4.5v15a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 6 19.5v-15A2.5 2.5 0 0 1 8.5 2zM12 18h.01'],
  composerFooter: ['M5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11A2.5 2.5 0 0 1 5.5 4zM3 15h18M7 17.5h3M13 17.5h4'],
  refresh: ['M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6'],
  reconnect: ['M5 12.55a11 11 0 0 1 14.08 0M8.53 16.11a6 6 0 0 1 6.95 0', [12, 19.5, 1]],
  overview: ['M4.5 3h4A1.5 1.5 0 0 1 10 4.5v6A1.5 1.5 0 0 1 8.5 12h-4A1.5 1.5 0 0 1 3 10.5v-6A1.5 1.5 0 0 1 4.5 3zM15.5 3h4A1.5 1.5 0 0 1 21 4.5v2A1.5 1.5 0 0 1 19.5 8h-4A1.5 1.5 0 0 1 14 6.5v-2A1.5 1.5 0 0 1 15.5 3zM15.5 12h4a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-4a1.5 1.5 0 0 1-1.5-1.5v-6a1.5 1.5 0 0 1 1.5-1.5zM4.5 16h4a1.5 1.5 0 0 1 1.5 1.5v2A1.5 1.5 0 0 1 8.5 21h-4A1.5 1.5 0 0 1 3 19.5v-2A1.5 1.5 0 0 1 4.5 16z'],
  update: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 11.5L12 8l3.5 3.5M12 16V8'],
  unpair: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9'],
  back: ['M15 18l-6-6 6-6'],
  next: ['M9 18l6-6-6-6'],
};

export function syncEngineBadgeEl(node, engine = 'agy', available = true) {
  if (!node) return;
  setHidden(node, !available);
  const eng = engine === 'codex' ? 'codex' : 'agy';
  const label = eng === 'codex' ? 'Codex' : 'AGY';
  node.setAttribute('data-engine', eng);
  const textEl = node.querySelector?.('.rc-engine-badge-text');
  if (textEl) {
    textEl.textContent = label;
    const tip = eng === 'codex' ? '当前 Codex，点击切换至 AGY Studio' : '当前 AGY，点击切换至 Codex';
    node.setAttribute('title', tip);
    node.setAttribute('aria-label', tip);
  } else {
    node.textContent = label;
  }
}

export function createSvgIcon(kind, { size = 15, className = 'rc-svg-icon', variant = '' } = {}) {
  const isSettings = variant === 'settings';
  const svg = svgEl('svg', {
    class: className,
    width: size,
    height: size,
    viewBox: isSettings ? '0 0 24 24' : '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': isSettings ? '1.85' : '1.45',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  if (isSettings) {
    const [d, ...dots] = SETTINGS_ICONS_24[kind] || SETTINGS_ICONS_24.next;
    svg.appendChild(svgEl('path', { d }));
    for (const [cx, cy, r] of dots) svg.appendChild(svgEl('circle', { cx, cy, r, fill: 'currentColor' }));
    return svg;
  }
  const shapes = ICON_SHAPES[kind];
  if (shapes) {
    for (const [tag, attrs] of shapes) svg.appendChild(svgEl(tag, attrs));
  }
  return svg;
}

export function formatBytes(bytes, { kbDecimals = 1 } = {}) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) {
    return `${kbDecimals > 0 ? (n / 1024).toFixed(kbDecimals) : Math.max(1, Math.round(n / 1024))} KB`;
  }
  return `${Math.round(n)} B`;
}

export function resolveLayoutMode(pref, viewportWidth = 1024) {
  if (pref === 'desktop' || pref === 'mobile') return pref;
  const w = Number(viewportWidth);
  return Number.isFinite(w) && w >= DESKTOP_BREAKPOINT_PX ? 'desktop' : 'mobile';
}

export function formatResetCountdown(sec, nowMs = Date.now()) {
  const raw = Number(sec);
  if (!Number.isFinite(raw) || raw <= 0) return '';
  let total = raw;
  if (raw > 1e12) {
    total = Math.floor(raw / 1000) - Math.floor(nowMs / 1000);
  } else if (raw > 1e9) {
    total = Math.floor(raw) - Math.floor(nowMs / 1000);
  }
  if (!Number.isFinite(total) || total <= 0) return '';
  const mins = Math.ceil(total / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

const copyFlashTimers = new WeakMap();

export function copyTextWithFeedback(btn, text, { idleText = '复制', doneText = '已复制', textTarget = null } = {}) {
  const val = String(text ?? '');
  if (!val) return;
  copyPlainText(val)
    .then((ok) => {
      if (!ok || !btn) return;
      const prev = copyFlashTimers.get(btn);
      if (prev) clearTimeout(prev);
      const labelNode = textTarget || btn;
      labelNode.textContent = doneText;
      btn.setAttribute('data-copied', 'true');
      const timer = setTimeout(() => {
        copyFlashTimers.delete(btn);
        labelNode.textContent = idleText;
        btn.removeAttribute('data-copied');
      }, 1400);
      timer?.unref?.();
      copyFlashTimers.set(btn, timer);
    })
    .catch(() => {});
}

/* Safe DOM helper — strictly textContent / setAttribute only */
export function el(spec, propsOrChild, ...children) {
  const parts = String(spec).split('.');
  const node = document.createElement(parts[0] || 'div');
  const baseCls = parts.length > 1 ? parts.slice(1).filter(Boolean).join(' ') : '';
  if (baseCls) node.className = baseCls;
  const hasProps =
    propsOrChild !== null &&
    typeof propsOrChild === 'object' &&
    !Array.isArray(propsOrChild) &&
    !propsOrChild.nodeType;
  if (hasProps) {
    for (const [key, val] of Object.entries(propsOrChild)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'className') {
        const extra = String(val).trim();
        if (extra) node.className = baseCls ? `${baseCls} ${extra}` : extra;
        else if (!baseCls) node.className = '';
      } else if (key === 'text') {
        node.textContent = String(val);
      } else if (/^on[A-Z]/.test(key) && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key === 'disabled' || key === 'checked' || key === 'open') {
        node[key] = Boolean(val);
      } else if (key === 'value') {
        node.value = String(val);
      } else if (key === 'style') {
        if (typeof val === 'object') {
          for (const [cssProp, cssVal] of Object.entries(val)) {
            if (cssVal === undefined || cssVal === null || cssVal === false) continue;
            if (cssProp.startsWith('--') || cssProp.includes('-')) {
              node.style.setProperty(cssProp, String(cssVal));
            } else {
              node.style[cssProp] = String(cssVal);
            }
          }
        } else if (typeof val === 'string') {
          for (const decl of val.split(';')) {
            const idx = decl.indexOf(':');
            if (idx <= 0) continue;
            const prop = decl.slice(0, idx).trim();
            const v = decl.slice(idx + 1).trim();
            if (prop && v) node.style.setProperty(prop, v);
          }
        }
      } else if (/^on/i.test(key)) {
        // Never emit inline on* HTML attributes under strict script-src 'self' CSP
        continue;
      } else {
        node.setAttribute(key, String(val));
      }
    }
    return appendNodes(node, ...children);
  }
  return appendNodes(node, propsOrChild, ...children);
}

export function btn(className, content, onClick, attrs, ...kids) {
  const hasFn = typeof onClick === 'function';
  const extra = hasFn ? attrs : onClick && typeof onClick === 'object' ? onClick : attrs;
  const props = { type: 'button', ...(className ? { className } : {}), ...(extra || {}) };
  if (hasFn) props.onClick = onClick;
  return el('button', props, content, ...kids);
}

export function readFileAsDataUrl(
  file,
  { unavailableErr = 'file_reader_unavailable', readErr = 'file_read_failed' } = {}
) {
  return new Promise((resolve, reject) => {
    if (!file || typeof FileReader !== 'function') {
      reject(new Error(unavailableErr));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error(readErr));
    reader.readAsDataURL(file);
  });
}

export function renderScaledCanvas(source, origW, origH, maxEdge, dimFactor = 1) {
  const w0 = Math.max(1, origW || 1);
  const h0 = Math.max(1, origH || 1);
  const scale = Math.min(1, maxEdge / Math.max(w0, h0)) * dimFactor;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w0 * scale));
  canvas.height = Math.max(1, Math.round(h0 * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export function appendNodes(parent, ...items) {
  for (const child of items.flat(Infinity)) {
    if (child === undefined || child === null || child === false || child === '') continue;
    if (typeof child === 'string' || typeof child === 'number') {
      parent.appendChild(document.createTextNode(String(child)));
    } else {
      parent.appendChild(child);
    }
  }
  return parent;
}

export function toRunningSubagent(c, fallbackTitle = '') {
  return {
    id: c.id,
    title: c.title || c.summary || fallbackTitle || c.id,
    status: c.status,
    stepCount: Number(c.stepCount || 0),
  };
}

export function mergeSummariesDelta(prevList, data) {
  if (Array.isArray(data?.conversations)) return data.conversations;
  const next = new Map((Array.isArray(prevList) ? prevList : []).filter((c) => c?.id).map((c) => [c.id, { ...c }]));
  const prevBgById = new Map();
  for (const [cid, c] of next) prevBgById.set(cid, Boolean(c.backgroundRunning));
  const explicitWaitIds = new Set();
  const explicitRunIds = new Set();

  if (Array.isArray(data?.changed)) {
    for (const item of data.changed) {
      if (!item?.id) continue;
      if ('waitingSubagents' in item) explicitWaitIds.add(item.id);
      if ('runningSubagents' in item) explicitRunIds.add(item.id);
      const prevItem = next.get(item.id) || {};
      const merged = { ...prevItem, ...item };
      if ('waitingSteps' in item && !('waitingSubagents' in item)) {
        merged.waitingSubagents = Array.isArray(prevItem.waitingSubagents) ? prevItem.waitingSubagents : [];
      }
      next.set(item.id, merged);
    }
  }
  const removedIds = new Set(Array.isArray(data?.removed) ? data.removed : []);
  for (const rmId of removedIds) next.delete(rmId);
  if (data?.summaries && typeof data.summaries === 'object') {
    for (const [cid, patch] of Object.entries(data.summaries)) {
      if (patch === null) {
        next.delete(cid);
        removedIds.add(cid);
      } else {
        if ('waitingSubagents' in patch) explicitWaitIds.add(cid);
        if ('runningSubagents' in patch) explicitRunIds.add(cid);
        next.set(cid, { ...(next.get(cid) || { id: cid }), ...patch, id: cid });
      }
    }
  }

  const toWaitSub = (c, fb = '') => ({
    id: c.id,
    title: c.title || c.summary || fb || c.id,
    waitingSteps: c.waitingSteps,
  });
  const toIdMap = (arr) =>
    new Map((Array.isArray(arr) ? arr : []).filter((s) => s?.id && !removedIds.has(s.id)).map((s) => [s.id, s]));
  const reconcileRunList = (list, dropMissing = false) => {
    const out = [];
    const seen = new Set();
    for (const s of list) {
      if (!s?.id || removedIds.has(s.id) || seen.has(s.id)) continue;
      const live = next.get(s.id);
      if (live ? !isSubagentActive(live) : dropMissing) continue;
      seen.add(s.id);
      out.push(live ? toRunningSubagent(live, s.title) : s);
    }
    return { out, seen };
  };
  const isBgStopped = (pid, conv) =>
    !explicitRunIds.has(pid) &&
    prevBgById.get(pid) === true &&
    conv.backgroundRunning === false &&
    !isRunningStatus(conv.status);

  if (data?.byParent && typeof data.byParent === 'object') {
    for (const [pid, conv] of next) {
      if (!conv) continue;
      const prevSubMap = toIdMap(conv.waitingSubagents);
      const prevRunMap = toIdMap(conv.runningSubagents);
      const queue = Array.isArray(data.byParent[pid]) ? [...data.byParent[pid]] : [];
      if (queue.length === 0) {
        if (!explicitWaitIds.has(pid) || !Array.isArray(conv.waitingSubagents)) conv.waitingSubagents = [];
        conv.runningSubagents =
          explicitRunIds.has(pid) && Array.isArray(conv.runningSubagents)
            ? reconcileRunList(conv.runningSubagents).out
            : [];
        continue;
      }
      const seen = new Set([pid]);
      const wSubs = [];
      const rSubs = [];
      const bgStopped = isBgStopped(pid, conv);
      while (queue.length > 0) {
        const childId = queue.shift();
        if (!childId || seen.has(childId)) continue;
        seen.add(childId);
        const child = next.get(childId);
        if (child) {
          if (!child.archived && Array.isArray(child.waitingSteps) && child.waitingSteps.length > 0) {
            wSubs.push(toWaitSub(child));
          }
          if (isSubagentActive(child)) rSubs.push(toRunningSubagent(child));
        } else {
          const prevSub = prevSubMap.get(childId);
          if (prevSub && Array.isArray(prevSub.waitingSteps) && prevSub.waitingSteps.length > 0) wSubs.push(prevSub);
          if (prevRunMap.has(childId) && !bgStopped) rSubs.push(prevRunMap.get(childId));
        }
        const grand = data.byParent[childId];
        if (Array.isArray(grand)) for (const g of grand) queue.push(g);
      }
      conv.waitingSubagents = wSubs;
      conv.runningSubagents =
        explicitRunIds.has(pid) && Array.isArray(conv.runningSubagents)
          ? reconcileRunList(conv.runningSubagents).out
          : rSubs;
    }
  } else {
    const activeChildrenByParent = new Map();
    for (const c of next.values()) {
      if (c?.parentConversationId && isSubagentActive(c)) {
        const arr = activeChildrenByParent.get(c.parentConversationId) || [];
        arr.push(toRunningSubagent(c));
        activeChildrenByParent.set(c.parentConversationId, arr);
      }
    }
    for (const [pid, conv] of next) {
      if (!conv) continue;
      if (Array.isArray(conv.runningSubagents)) {
        const { out, seen } = reconcileRunList(conv.runningSubagents, isBgStopped(pid, conv));
        if (!explicitRunIds.has(pid)) {
          for (const ch of activeChildrenByParent.get(pid) || []) {
            if (!seen.has(ch.id)) out.push(ch);
          }
        }
        conv.runningSubagents = out;
      } else if (activeChildrenByParent.has(pid)) {
        conv.runningSubagents = activeChildrenByParent.get(pid);
      }
      if (Array.isArray(conv.waitingSubagents) && conv.waitingSubagents.length > 0 && !explicitWaitIds.has(pid)) {
        conv.waitingSubagents = conv.waitingSubagents.reduce((acc, s) => {
          if (!s?.id || removedIds.has(s.id)) return acc;
          const live = next.get(s.id);
          if (!live) acc.push(s);
          else if (!live.archived && Array.isArray(live.waitingSteps) && live.waitingSteps.length > 0) {
            acc.push(toWaitSub(live, s.title));
          }
          return acc;
        }, []);
      }
    }
  }
  return Array.from(next.values());
}

export function clearNode(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

export const div = (className, ...kids) => el('div', className ? { className } : {}, ...kids);
export const span = (className, text, extra, ...kids) =>
  el('span', { ...(className ? { className } : {}), ...(text != null ? { text } : {}), ...extra }, ...kids);
export const checklistIcon = (st) =>
  st === 'done' ? '✓' : st === 'in_progress' ? '●' : st === 'failed' ? '✕' : st === 'skipped' ? '–' : '○';
export const pill = (text, tone, cls = '') =>
  el('span', { className: cls ? `rc-pill ${cls}` : 'rc-pill', ...(tone ? { 'data-tone': tone } : {}), text });
export const btnSm = (cls, text, onClick, extra, ...kids) =>
  btn(cls ? `rc-btn is-sm ${cls}` : 'rc-btn is-sm', text, onClick, extra, ...kids);
export const attrs = (node, obj) => {
  if (node) for (const [k, v] of Object.entries(obj)) if (v != null) node.setAttribute(k, String(v));
};
export const kvRow = (label, valNode, cls = 'rc-ov-kv', labelCls = 'rc-ov-muted') =>
  el('div', { className: cls }, el('span', { className: labelCls, text: label }), valNode);
export const setHidden = (node, hidden) => {
  node?.classList.toggle('rc-hidden', Boolean(hidden));
};

export function formatTime(ts) {
  if (!ts) return '';
  const d = typeof ts === 'number' ? new Date(ts) : new Date(String(ts));
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatRelativeTime(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
  if (!Number.isFinite(ms)) return '';
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

export function isRunningStatus(status) {
  if (status === 2 || status === 8) return true;
  const s = String(status || '').toUpperCase();
  return s.includes('RUNNING') || s.includes('WAITING');
}

export function isConversationTurnActive(convo, snap = null, streamEntry = null) {
  const streamActive = Boolean(
    typeof streamEntry === 'object' && streamEntry && isRunningStatus(streamEntry.status)
  );
  if (streamActive) return true;
  if (typeof snap?.turnActive === 'boolean') return snap.turnActive;
  if (typeof convo?.turnActive === 'boolean') return convo.turnActive;
  const authStatus = snap?.status ?? convo?.status;
  if (!isRunningStatus(authStatus)) return false;
  const waitingLen =
    (Array.isArray(snap?.waitingSteps) ? snap.waitingSteps.length : 0) +
    (Array.isArray(convo?.waitingSteps) ? convo.waitingSteps.length : 0);
  if (waitingLen > 0) return true;
  // Fallback for un-restarted legacy desktop tap where background-only tasks still report RUNNING:
  // if the latest step is a completed final assistant response with no pending tool calls, the turn itself is idle.
  const steps = Array.isArray(snap?.steps) ? snap.steps : null;
  if (steps && steps.length > 0 && !snap?.streamingText) {
    const last = steps[steps.length - 1];
    const lastType = String(last?.type || '');
    const lastStatus = String(last?.status || '').toUpperCase();
    const hasToolCalls = Array.isArray(last?.toolCalls) && last.toolCalls.length > 0;
    if ((lastType === 'PLANNER_RESPONSE' || lastType === '15') && lastStatus === 'DONE' && !hasToolCalls) {
      return false;
    }
  }
  return true;
}

export function isSubagentActive(c) {
  return Boolean(
    c &&
      !c.archived &&
      String(c.status || '').toUpperCase() !== 'KILLED' &&
      (isRunningStatus(c.status) || Boolean(c.backgroundRunning))
  );
}

export function filterActiveRunningSubagents(convo, conversations = null) {
  const subs = Array.isArray(convo?.runningSubagents) ? convo.runningSubagents : [];
  if (!subs.length) return [];
  const liveMap =
    Array.isArray(conversations) && conversations.length
      ? new Map(conversations.filter((c) => c?.id).map((c) => [c.id, c]))
      : null;
  return subs.filter((s) => s?.id && (!liveMap?.has(s.id) || isSubagentActive(liveMap.get(s.id))));
}

export function hasBackgroundTasks(convo, snap = null, conversations = null) {
  if (snap?.backgroundRunning || convo?.backgroundRunning) return true;
  return filterActiveRunningSubagents(convo, conversations).length > 0;
}

export function normalizeRunStatus(status) {
  if (status === 2) return { label: '运行中', tone: 'info' };
  if (status === 8) return { label: '待处理', tone: 'warn' };
  if (status === 4 || status === 7) return { label: '错误', tone: 'danger' };
  if (status === 6) return { label: '已取消', tone: 'neutral' };
  const s = String(status || '').toUpperCase();
  if (s.includes('RUNNING')) return { label: '运行中', tone: 'info' };
  if (s.includes('ERROR') || s.includes('FAIL')) return { label: '错误', tone: 'danger' };
  if (s.includes('CANCEL')) return { label: '已取消', tone: 'neutral' };
  if (s.includes('IDLE') || status === 1 || status === 3) return { label: '空闲', tone: 'neutral' };
  return { label: s || '未知', tone: 'neutral' };
}

const UI_NUM_STEP_STATUS = {
  1: ['QUEUED', 'neutral'],
  2: ['RUNNING', 'info'],
  3: ['DONE', 'ok'],
  4: ['ERROR', 'danger'],
  5: ['CLEARED', 'neutral'],
  6: ['CANCELED', 'warn'],
  7: ['ERROR', 'danger'],
  8: ['WAITING', 'warn'],
};
const UI_STR_STEP_TONE = { DONE: 'ok', RUNNING: 'info', ERROR: 'danger' };

export function normalizeStepStatus(status) {
  if (typeof status === 'number' && Object.hasOwn(UI_NUM_STEP_STATUS, status)) {
    const [label, tone] = UI_NUM_STEP_STATUS[status];
    return { label, tone };
  }
  const s = String(status || '').toUpperCase();
  return { label: s || 'STEP', tone: Object.hasOwn(UI_STR_STEP_TONE, s) ? UI_STR_STEP_TONE[s] : 'neutral' };
}

export function reconcilePreservedOlderSteps(olderSteps, { nextMin = null, activeStepIndices = null } = {}) {
  if (!Array.isArray(olderSteps) || olderSteps.length === 0) return [];
  const activeSet = Array.isArray(activeStepIndices)
    ? new Set(activeStepIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n)))
    : null;
  const out = [];
  for (const s of olderSteps) {
    if (!s || !Number.isInteger(s.idx)) continue;
    if (Number.isInteger(nextMin) && s.idx >= nextMin) continue;
    const norm = normalizeStepStatus(s.status).label;
    const isActiveLike = norm === 'RUNNING' || norm === 'QUEUED' || norm === 'PENDING';
    if (isActiveLike && (!activeSet || !activeSet.has(s.idx))) {
      out.push({ ...s, status: 'DONE' });
    } else {
      out.push(s);
    }
  }
  return out;
}

export function buildTimelineLoadingSkeleton(label = '正在加载会话') {
  const mkBar = (cls) => el(`span.rc-skel-bar.${cls}`);
  return el(
    'div.rc-loading-shell',
    { role: 'status', 'aria-live': 'polite', 'aria-busy': 'true' },
    el(
      'div.rc-loading-banner',
      el('span.rc-loading-orbit', { 'aria-hidden': 'true' }),
      el('span.rc-loading-label', label),
      el(
        'span.rc-loading-dots',
        { 'aria-hidden': 'true' },
        el('span.rc-loading-dot'),
        el('span.rc-loading-dot'),
        el('span.rc-loading-dot')
      )
    ),
    el(
      'div.rc-loading-skeleton',
      { 'aria-hidden': 'true' },
      el('div.rc-skel-row.is-user', el('div.rc-skel-bubble', mkBar('is-w78'), mkBar('is-w46'))),
      el(
        'div.rc-skel-row.is-assistant.is-delay-1',
        el('div.rc-skel-card', el('div.rc-skel-chip'), mkBar('is-w92'), mkBar('is-w78'), mkBar('is-w54'))
      ),
      el('div.rc-skel-row.is-user.is-delay-2', el('div.rc-skel-bubble.is-compact', mkBar('is-w64'))),
      el('div.rc-skel-row.is-assistant.is-delay-3', el('div.rc-skel-card', mkBar('is-w84'), mkBar('is-w60')))
    )
  );
}

const PRESET_BADGES = [
  ['UNSPECIFIED (0)', 'warn'],
  ['SAFE (1)', 'ok'],
  ['REVIEW (2)', 'ok'],
  ['TURBO (3)', 'danger'],
];

export function formatPresetBadge(preset) {
  if (typeof preset === 'boolean' || preset === null || preset === undefined) {
    return { label: 'Preset 未知', tone: 'warn' };
  }
  if (typeof preset === 'string' && !/^\d+$/.test(preset.trim())) {
    return { label: 'Preset 未知', tone: 'warn' };
  }
  const n = Number(preset);
  if (PRESET_BADGES[n]) return { label: PRESET_BADGES[n][0], tone: PRESET_BADGES[n][1] };
  return { label: Number.isFinite(n) ? `Preset ${n}` : 'Preset 未知', tone: 'warn' };
}

const WS_STATUS_MAP = {
  connected: ['已连接', 'ok'],
  connecting: ['握手连接中', 'warn'],
  reconnecting: ['重连中…', 'warn', true],
  offline: ['网络已断开', 'warn', true],
  auth_expired: ['登录态已过期', 'danger'],
  revoked: ['设备已吊销', 'danger'],
  error: ['连接异常', 'danger', true],
};

export function normalizeWsStatus(status, detail = '') {
  const hit = Object.hasOwn(WS_STATUS_MAP, status) ? WS_STATUS_MAP[status] : null;
  if (!hit) return { label: '未连接', tone: 'neutral' };
  return { label: hit[2] ? detail || hit[0] : hit[0], tone: hit[1] };
}

export function shortFingerprint(fp) {
  const s = String(fp || '');
  if (!s) return '未知';
  if (s.length <= 20) return s;
  return `${s.slice(0, 10)}…${s.slice(-8)}`;
}

export function requiresTurboAck(preset) {
  return isTurboPreset(preset);
}

const convoLabel = (c) => c.title || c.summary || c.id.slice(0, 8);

export function collectPendingApprovals(state) {
  const out = [], seenKeys = new Set(), byId = new Map(state.conversations.map((c) => [c.id, c]));
  const pushWaiting = (cascadeId, title, parentTitle, isSubagent, w) => {
    if (!w || typeof w !== 'object') return;
    const key = `${cascadeId}:${w.stepIndex ?? ''}:${w.waitingStepHash || w.toolName || ''}`;
    if (!seenKeys.has(key)) { seenKeys.add(key); out.push({ cascadeId, title, parentTitle, isSubagent, ...w }); }
  };
  for (const convo of state.conversations) {
    const label = convoLabel(convo), parentTitle = convo.parentConversationId ? byId.get(convo.parentConversationId)?.title || null : null;
    for (const w of Array.isArray(convo.waitingSteps) ? convo.waitingSteps : []) pushWaiting(convo.id, label, parentTitle, Boolean(convo.parentConversationId), w);
    for (const sub of Array.isArray(convo.waitingSubagents) ? convo.waitingSubagents : []) {
      if (!sub?.id) continue;
      for (const w of Array.isArray(sub.waitingSteps) ? sub.waitingSteps : []) pushWaiting(sub.id, convoLabel(sub), label, true, w);
    }
  }
  return out;
}

export function getEffectiveWaitingCount(state, convo) {
  let count = Array.isArray(convo.waitingSteps) ? convo.waitingSteps.length : 0;
  const counted = new Set();
  for (const sub of Array.isArray(convo.waitingSubagents) ? convo.waitingSubagents : []) {
    if (sub?.id) { counted.add(sub.id); count += Array.isArray(sub.waitingSteps) ? sub.waitingSteps.length : 0; }
  }
  for (const c of state.conversations) {
    if (c.parentConversationId === convo.id && !counted.has(c.id) && Array.isArray(c.waitingSteps)) count += c.waitingSteps.length;
  }
  return count;
}

export function findConversationMeta(state, cascadeId) {
  if (!cascadeId) return null;
  const direct = state.conversations.find((c) => c.id === cascadeId);
  if (direct) return direct;
  for (const parent of state.conversations) {
    const hit = (Array.isArray(parent.waitingSubagents) ? parent.waitingSubagents : []).find((s) => s?.id === cascadeId);
    if (hit) return { id: hit.id, title: hit.title || hit.summary || hit.id, summary: hit.summary || '', status: 'WAITING', parentConversationId: parent.id, waitingSteps: Array.isArray(hit.waitingSteps) ? hit.waitingSteps : [] };
  }
  return null;
}

export function isConversationBusy(state, c) {
  if (!c || !c.id) return false;
  // A Codex terminal may outlive its reply indefinitely.
  return Boolean(c.turnActive || isRunningStatus(c.status) || (state?.activeEngine !== 'codex' && hasBackgroundTasks(c, null, state?.conversations)));
}

export function isConversationUnread(state, c, unreadSet = null) {
  if (!c?.id || !(unreadSet?.has?.(c.id) || c.unread)) return false;
  return !isConversationBusy(state, c) && getEffectiveWaitingCount(state, c) === 0;
}

export function filterConversations(state, unreadIds = null) {
  const q = state.searchQuery.trim().toLowerCase();
  const rawU = unreadIds ?? state?.unreadIds;
  const uSet = state.filter === 'unread' ? (rawU instanceof Set ? rawU : new Set(Array.isArray(rawU) ? rawU : [])) : null;
  return state.conversations
    .filter((c) => {
      if (!state.includeSubagents && c.parentConversationId) return false;
      if (state.selectedProjectId) {
        const wtMeta = state.studioOverview?.worktreeByCid?.[c.id];
        const cidPid = String(c.projectId || wtMeta?.projectId || '');
        if (cidPid !== state.selectedProjectId) return false;
      }
      if (state.filter === 'running' && !isRunningStatus(c.status) && !hasBackgroundTasks(c, null, state.conversations)) return false;
      if (state.filter === 'waiting' && getEffectiveWaitingCount(state, c) === 0) return false;
      if (state.filter === 'unread' && !isConversationUnread(state, c, uSet)) return false;
      if (q) {
        const wtMeta = state.studioOverview?.worktreeByCid?.[c.id];
        const projects = Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [];
        const pid = String(c.projectId || wtMeta?.projectId || '');
        const projName = pid ? projects.find((p) => p.id === pid)?.name || '' : '';
        const hay = `${c.title || ''} ${c.summary || ''} ${c.id || ''} ${wtMeta?.branch || ''} ${wtMeta?.repoName || ''} ${projName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const wa = getEffectiveWaitingCount(state, a) > 0 ? 1 : 0;
      const wb = getEffectiveWaitingCount(state, b) > 0 ? 1 : 0;
      if (wa !== wb) return wb - wa;
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (pa && pb) {
        const oa = Number.isInteger(a.pinnedOrder) ? a.pinnedOrder : 9999;
        const ob = Number.isInteger(b.pinnedOrder) ? b.pinnedOrder : 9999;
        if (oa !== ob) return oa - ob;
      }
      const ta = Number(a.lastModifiedTime || 0) || Date.parse(a.lastModifiedTime || 0) || 0;
      const tb = Number(b.lastModifiedTime || 0) || Date.parse(b.lastModifiedTime || 0) || 0;
      return tb - ta;
    });
}

const MODAL_FOCUS_SEL = 'button:not([disabled]),[href],input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const modalTraps = new WeakMap();
const trapStack = [];

function isVisCtrl(n, hasLayout) {
  if (!n || n.disabled || n.hidden || n.getAttribute?.('aria-hidden') === 'true' || n.closest?.('.rc-hidden,[hidden]')) return false;
  if (typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(n);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
  }
  if (hasLayout && n.getBoundingClientRect) {
    const r = n.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
  }
  return true;
}

function focusSafe(n, ps = true) {
  if (!n?.focus) return;
  try { n.focus(ps ? { preventScroll: true } : undefined); } catch { try { n.focus(); } catch {} }
}

function getFocusables(dlg) {
  const dr = dlg?.getBoundingClientRect?.();
  const hasLayout = Boolean(dr && (dr.width > 0 || dr.height > 0));
  return Array.from(dlg?.querySelectorAll?.(MODAL_FOCUS_SEL) || []).filter((n) => isVisCtrl(n, hasLayout));
}

export function activateFocusTrap(host, dialog, triggerEl = null, initialFocusEl = null) {
  const doc = dialog?.ownerDocument || host?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!host || !dialog || !doc) return;
  if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
  let entry = modalTraps.get(host);
  if (!entry) {
    const okTrig = (n) => Boolean(n && n.nodeType === 1 && n !== doc.body && n !== doc.documentElement && !host.contains(n));
    const onKey = (ev) => {
      if (ev.key !== 'Tab' || trapStack[trapStack.length - 1] !== entry || !entry.dialog?.isConnected) return;
      const list = getFocusables(entry.dialog);
      ev.preventDefault();
      if (!list.length) return focusSafe(entry.dialog);
      const idx = doc.activeElement && entry.dialog.contains(doc.activeElement) ? list.indexOf(doc.activeElement) : -1;
      const next = ev.shiftKey ? (idx <= 0 ? list.length - 1 : idx - 1) : (idx < 0 || idx >= list.length - 1 ? 0 : idx + 1);
      focusSafe(list[next], false);
    };
    entry = { host, dialog, doc, triggerEl: okTrig(triggerEl) ? triggerEl : okTrig(doc.activeElement) ? doc.activeElement : null, onKey };
    modalTraps.set(host, entry);
    trapStack.push(entry);
    doc.addEventListener('keydown', onKey, true);
  } else {
    entry.dialog = dialog;
  }
  if (!doc.activeElement || !dialog.contains(doc.activeElement)) {
    const list = getFocusables(dialog);
    focusSafe(initialFocusEl && list.includes(initialFocusEl) ? initialFocusEl : list[0] || dialog);
  }
}

export function releaseFocusTrap(host, restoreFocus = true) {
  const entry = host && modalTraps.get(host);
  if (!entry) return;
  modalTraps.delete(host);
  const idx = trapStack.indexOf(entry);
  if (idx >= 0) trapStack.splice(idx, 1);
  entry.doc?.removeEventListener?.('keydown', entry.onKey, true);
  const trig = entry.triggerEl;
  if (!restoreFocus || !trig?.isConnected) return;
  const br = entry.doc?.body?.getBoundingClientRect?.();
  if (isVisCtrl(trig, Boolean(br && (br.width > 0 || br.height > 0)))) focusSafe(trig);
}

export const DEFAULT_MAX_ATTACHMENTS = 6;
export const MIN_MAX_ATTACHMENTS = 1;
export const MAX_MAX_ATTACHMENTS = 12;

export function normalizeMaxAttachments(val) {
  if (val === undefined || val === null || val === '') return DEFAULT_MAX_ATTACHMENTS;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return DEFAULT_MAX_ATTACHMENTS;
  return Math.min(MAX_MAX_ATTACHMENTS, Math.max(MIN_MAX_ATTACHMENTS, n));
}

export async function copyPlainText(text) {
  const str = String(text || '');
  if (!str) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  try {
    if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      Object.assign(ta.style, { position: 'fixed', left: '-9999px', top: '-9999px', opacity: '0' });
      document.body.appendChild(ta);
      try {
        ta.select();
        return Boolean(document.execCommand('copy'));
      } finally { ta.remove(); }
    }
  } catch {}
  return false;
}
