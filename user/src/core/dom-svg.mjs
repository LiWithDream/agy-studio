/**
 * Shared Pure-DOM & SVG builder utilities for user/src/* modules.
 * Thin layer over studio/shared/dom-kit.mjs — zero innerHTML/outerHTML/insertAdjacentHTML.
 */
import {
  h,
  svgEl,
  clear,
  fragmentWithDoc,
  text,
  setLeafText,
  resolveDoc,
} from '../../../studio/shared/dom-kit.mjs';

export { h, svgEl, clear, fragmentWithDoc, text, setLeafText, resolveDoc };

function appendItems(parent, items, doc) {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === null || item === undefined || item === false || item === true) continue;
    if (Array.isArray(item)) {
      appendItems(parent, item, doc);
    } else if (typeof item === 'string' || typeof item === 'number') {
      parent.appendChild(
        doc && typeof doc.createTextNode === 'function'
          ? doc.createTextNode(String(item))
          : text(String(item), doc)
      );
    } else if (typeof item === 'object' && item.nodeType === 11 && Array.isArray(item._fallbackNodes)) {
      appendItems(parent, item._fallbackNodes, doc);
    } else if (typeof item === 'object' && typeof item.nodeType === 'number') {
      parent.appendChild(item);
    }
  }
}

export function setChildren(el, ...items) {
  if (!el) return el;
  clear(el);
  const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
  appendItems(el, items, doc);
  return el;
}

function buildSvgShape(spec, doc) {
  if (!spec) return null;
  if (typeof spec === 'string') {
    return svgEl('path', doc ? { doc, d: spec } : { d: spec });
  }
  if (Array.isArray(spec)) {
    const [tag, attrs, ...children] = spec;
    const props = doc ? { doc, ...(attrs || {}) } : attrs || {};
    return svgEl(tag, props, ...children.map((c) => buildSvgShape(c, doc)));
  }
  if (typeof spec === 'object' && typeof spec.nodeType === 'number') return spec;
  return null;
}

export function mkSvg(attrs = {}, shapes = [], doc = null) {
  const props = { 'aria-hidden': 'true', ...attrs };
  if (doc) props.doc = doc;
  return svgEl('svg', props, ...shapes.map((s) => buildSvgShape(s, doc)));
}

export function strokeSvg(size, shapes, extra = {}, vb = '0 0 16 16', doc = null) {
  return mkSvg(
    {
      width: size,
      height: size,
      viewBox: vb,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      ...extra,
    },
    shapes,
    doc
  );
}

export function renderIcon(icon, doc = null) {
  if (!icon) return null;
  if (typeof icon === 'function') {
    const out = icon(doc);
    if (typeof out === 'string') return out ? text(out, doc) : null;
    return out || null;
  }
  if (typeof icon === 'object' && typeof icon.nodeType === 'number') {
    return typeof icon.cloneNode === 'function' ? icon.cloneNode(true) : icon;
  }
  if (typeof icon === 'string') {
    return text(icon, doc);
  }
  return null;
}

export const iconFolder16 = (size = 14, sw = '1.4', extra = {}, doc = null) =>
  strokeSvg(
    size,
    ['M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z'],
    { 'stroke-width': sw, ...extra },
    '0 0 16 16',
    doc
  );

export const iconPlus16 = (size = 14, sw = '1.6', extra = {}, doc = null) =>
  strokeSvg(size, ['M8 3.2v9.6M3.2 8h9.6'], { 'stroke-width': sw, 'stroke-linejoin': null, ...extra }, '0 0 16 16', doc);

export const iconChevronDown16 = (size = 13, sw = '1.5', extra = {}, doc = null) =>
  strokeSvg(size, ['M4.5 6.2L8 9.8l3.5-3.6'], { 'stroke-width': sw, ...extra }, '0 0 16 16', doc);

export const iconRecentPin = (doc = null) =>
  strokeSvg(
    13,
    ['M9.7 2.8l3.5 3.5-1.4 1.4-.9-.3-2.6 2.6.4 1.6-1.1 1.1-2.5-2.5-2.6 2.6-.7-.7 2.6-2.6-2.5-2.5 1.1-1.1 1.6.4 2.6-2.6-.3-.9z'],
    { 'stroke-width': '1.4' },
    '0 0 16 16',
    doc
  );

export const iconRecentMore = (doc = null) =>
  mkSvg(
    { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'currentColor' },
    [
      ['circle', { cx: 3.5, cy: 8, r: 1.2 }],
      ['circle', { cx: 8, cy: 8, r: 1.2 }],
      ['circle', { cx: 12.5, cy: 8, r: 1.2 }],
    ],
    doc
  );

export const iconRecentFolder = (doc = null) =>
  strokeSvg(
    13,
    ['M2.2 4.4A1.2 1.2 0 0 1 3.4 3.2h3.1l1.2 1.3h4.9a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.4z'],
    { 'stroke-width': '1.4' },
    '0 0 16 16',
    doc
  );

export const iconRecentRename = (doc = null) =>
  strokeSvg(13, ['M11.3 2.7l2 2-7.8 7.8-2.6.6.6-2.6 7.8-7.8z'], { 'stroke-width': '1.4' }, '0 0 16 16', doc);

export const iconRecentArchive = (doc = null) =>
  strokeSvg(
    13,
    [
      ['rect', { x: 2.2, y: 3, width: 11.6, height: 2.8, rx: 0.8 }],
      'M3.2 5.8v6.4a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.8',
      'M6.4 8.8h3.2',
    ],
    { 'stroke-width': '1.4' },
    '0 0 16 16',
    doc
  );

export const iconRecentTrash = (doc = null) =>
  strokeSvg(
    13,
    [
      'M3 4.5h10M6 4.5V3.3a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.2',
      'M4.2 4.5l.7 8.1a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.7-8.1',
    ],
    { 'stroke-width': '1.4' },
    '0 0 16 16',
    doc
  );

export const iconRecentCopy = (doc = null) =>
  strokeSvg(
    13,
    [
      ['rect', { x: 5.2, y: 5.2, width: 8, height: 8, rx: 1.4 }],
      'M10.8 5.2V3.6a1.4 1.4 0 0 0-1.4-1.4H3.6a1.4 1.4 0 0 0-1.4 1.4v5.8a1.4 1.4 0 0 0 1.4 1.4h1.6',
    ],
    { 'stroke-width': '1.4' },
    '0 0 16 16',
    doc
  );

export function iconPendingGlyph(subkind, doc = null) {
  if (subkind === 'terminal') {
    return strokeSvg(
      12,
      [
        ['path', { class: 'ag-pend-term-prompt', d: 'M3.5 5l3 3-3 3' }],
        ['path', { class: 'ag-pend-term-cursor', d: 'M8 11h4.5' }],
      ],
      { class: 'ag-pend-svg ag-pend-svg-term', 'stroke-width': '1.55' },
      '0 0 16 16',
      doc
    );
  }
  if (subkind === 'lock') {
    return strokeSvg(
      12,
      [
        ['path', { class: 'ag-pend-lock-shackle', d: 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2' }],
        ['rect', { class: 'ag-pend-lock-body', x: 3.5, y: 7, width: 9, height: 6, rx: 1.5 }],
      ],
      { class: 'ag-pend-svg ag-pend-svg-lock', 'stroke-width': '1.45' },
      '0 0 16 16',
      doc
    );
  }
  return strokeSvg(
    12,
    [
      [
        'g',
        { class: 'ag-pend-bell-body' },
        'M11.5 6.5a3.5 3.5 0 1 0-7 0c0 3.2-1.3 4.3-1.3 4.3h9.6s-1.3-1.1-1.3-4.3',
        'M6.8 13a1.3 1.3 0 0 0 2.4 0',
      ],
    ],
    { class: 'ag-pend-svg ag-pend-svg-bell', 'stroke-width': '1.45' },
    '0 0 16 16',
    doc
  );
}
