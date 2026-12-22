/**
 * Semantic AX/DOM snapshot reducer & budget-enforced paginator.
 * Strips nameless decorative wrappers & preload noise, assigns versioned
 * `@r<rev>:<idx>` refs, and enforces `<= MAX_OBSERVATION_PAGE_BYTES` (48 KiB).
 */
import {
  ERROR_CODES,
  MAX_OBSERVATION_PAGE_BYTES,
  measureUtf8Bytes,
} from '../../../../shared/automation-protocol.mjs';

export const DECORATIVE_ROLES = Object.freeze(new Set([
  'generic',
  'none',
  'presentation',
  'InlineTextBox',
  'LineBreak',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
]));

export const PRELOAD_NOISE_TAGS = Object.freeze(new Set([
  'script',
  'style',
  'noscript',
  'template',
  'link',
  'meta',
  'head',
]));

export const INTERACTIVE_ROLES = Object.freeze(new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'slider',
  'spinbutton',
  'file',
]));

const SEMANTIC_REF_RE = /^@r([A-Za-z0-9._-]+):(\d+)$/;
const CURSOR_RE = /^c:(\d+):([A-Za-z0-9._-]+)$/;

export function parseSemanticRef(ref) {
  const m = SEMANTIC_REF_RE.exec(String(ref || '').trim());
  if (!m) return null;
  return { docRev: m[1], index: Number(m[2]) };
}

export function parseSnapshotCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') {
    return { ok: true, offset: 0, docRev: null };
  }
  const m = CURSOR_RE.exec(String(cursor).trim());
  if (!m) {
    return { ok: false, code: 'invalid_cursor', message: `Invalid semantic snapshot cursor: ${String(cursor)}` };
  }
  return { ok: true, offset: Number(m[1]), docRev: m[2] };
}

function readPropValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object' && 'value' in val) return String(val.value ?? '');
  return String(val);
}

function isPreloadOrNoiseNode(node) {
  if (!node || typeof node !== 'object') return true;
  if (node.ignored || node.hidden) return true;
  const tag = String(node.tagName || node.nodeName || '').toLowerCase();
  if (PRELOAD_NOISE_TAGS.has(tag)) return true;
  const rel = String(node.rel || node.attributes?.rel || '').toLowerCase();
  if (rel === 'preload' || rel === 'prefetch' || rel === 'modulepreload') return true;
  return false;
}

function isDecorativeNameless(node, role, name, value) {
  if (INTERACTIVE_ROLES.has(role)) return false;
  if (!DECORATIVE_ROLES.has(role) && role !== 'div' && role !== 'span') return false;
  return !name && !value;
}

export function normalizeRawNodes(rawNodes = []) {
  const kept = [];
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object') return;
    if (isPreloadOrNoiseNode(node)) return;

    const role = readPropValue(node.role).trim() || String(node.tagName || '').toLowerCase() || 'generic';
    const name = readPropValue(node.name).replace(/\s+/g, ' ').trim().slice(0, 200);
    const value = readPropValue(node.value).replace(/\s+/g, ' ').trim().slice(0, 200);
    const children = Array.isArray(node.children) ? node.children : [];

    if (isDecorativeNameless(node, role, name, value)) {
      for (const child of children) visit(child, depth);
      return;
    }

    if (role === 'StaticText' && !name && !value) {
      return;
    }

    const props = Array.isArray(node.properties) ? node.properties : [];
    const readAxProp = (key) => {
      const hit = props.find((p) => p?.name === key);
      return hit ? readPropValue(hit.value).trim() : '';
    };
    const inputType = (readPropValue(node.inputType || node.attributes?.type) || readAxProp('type')).trim().toLowerCase();
    const autocomplete = (readPropValue(node.autocomplete || node.attributes?.autocomplete) || readAxProp('autocomplete')).trim().toLowerCase();
    const placeholder = (readPropValue(node.placeholder || node.attributes?.placeholder) || readAxProp('placeholder')).trim().slice(0, 120);
    const fieldName = (readPropValue(node.fieldName || node.attributes?.name) || '').trim().slice(0, 120);
    const ownAttr = node.attributes?.['data-maga-own'];

    kept.push({
      role,
      name,
      ...(value ? { value } : {}),
      ...(inputType ? { inputType } : {}),
      ...(autocomplete ? { autocomplete } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(fieldName ? { fieldName } : {}),
      ...(ownAttr !== undefined ? { attributes: { 'data-maga-own': String(ownAttr) } } : {}),
      depth: Math.min(depth, 16),
      interactive: INTERACTIVE_ROLES.has(role),
      ...(node.disabled ? { disabled: true } : {}),
      ...(node.focused ? { focused: true } : {}),
      ...(node.checked !== undefined ? { checked: Boolean(node.checked) } : {}),
      ...(node.backendDOMNodeId !== undefined ? { backendDOMNodeId: node.backendDOMNodeId } : {}),
      ...(node.nodeId !== undefined ? { nodeId: node.nodeId } : {}),
      ...(node.bounds ? { bounds: node.bounds } : {}),
    });

    for (const child of children) visit(child, depth + 1);
  };

  for (const node of Array.isArray(rawNodes) ? rawNodes : []) {
    visit(node, 0);
  }
  return kept;
}

export function buildSemanticSnapshot({
  nodes = [],
  docRev = '1',
  url = '',
  title = '',
  cursor = null,
  maxBytes = MAX_OBSERVATION_PAGE_BYTES,
} = {}) {
  const rev = String(docRev || '1');
  const budget = Math.min(
    MAX_OBSERVATION_PAGE_BYTES,
    Math.max(1024, Number.isFinite(Number(maxBytes)) ? Number(maxBytes) : MAX_OBSERVATION_PAGE_BYTES)
  );

  const parsedCursor = parseSnapshotCursor(cursor);
  if (!parsedCursor.ok) {
    return { ok: false, error: { code: parsedCursor.code, message: parsedCursor.message } };
  }
  if (parsedCursor.docRev !== null && parsedCursor.docRev !== rev) {
    return {
      ok: false,
      error: {
        code: ERROR_CODES.TARGET_STALE,
        message: `Snapshot cursor docRev '${parsedCursor.docRev}' does not match current docRev '${rev}'`,
      },
    };
  }

  const semanticNodes = normalizeRawNodes(nodes);
  const startIndex = Math.min(parsedCursor.offset, semanticNodes.length);
  const items = [];
  const refMap = {};

  const buildEnvelope = (pageItems, nextCursor, truncated) => ({
    ok: true,
    docRev: rev,
    url: String(url || '').slice(0, 512),
    title: String(title || '').slice(0, 200),
    totalNodes: semanticNodes.length,
    offset: startIndex,
    count: pageItems.length,
    truncated,
    nextCursor,
    items: pageItems,
  });

  let idx = startIndex;
  for (; idx < semanticNodes.length; idx += 1) {
    const src = semanticNodes[idx];
    const ref = `@r${rev}:${idx}`;
    const compactItem = {
      ref,
      role: src.role,
      ...(src.name ? { name: src.name } : {}),
      ...(src.value ? { value: src.value } : {}),
      depth: src.depth,
      ...(src.interactive ? { interactive: true } : {}),
      ...(src.disabled ? { disabled: true } : {}),
      ...(src.focused ? { focused: true } : {}),
      ...(src.checked !== undefined ? { checked: src.checked } : {}),
    };

    const tentativeCursor = idx + 1 < semanticNodes.length ? `c:${idx + 1}:${rev}` : null;
    const tentative = buildEnvelope([...items, compactItem], tentativeCursor, idx + 1 < semanticNodes.length);
    if (measureUtf8Bytes(tentative) > budget) {
      if (items.length === 0) {
        // Shrink single oversized item so pagination always makes forward progress under budget.
        const minimal = { ref, role: src.role, name: String(src.name || '').slice(0, 64), depth: src.depth };
        items.push(minimal);
        refMap[ref] = src;
        idx += 1;
      }
      break;
    }

    items.push(compactItem);
    refMap[ref] = src;
  }

  const truncated = idx < semanticNodes.length;
  const nextCursor = truncated ? `c:${idx}:${rev}` : null;
  const page = buildEnvelope(items, nextCursor, truncated);
  const bytes = measureUtf8Bytes(page);

  return {
    ...page,
    bytes,
    refMap,
  };
}
