/**
 * Shared composer DOM queries, Pure-DOM element builder, workspace URI decoding,
 * bounded LRU/generation-guarded RPC caches, persisted dismiss stores, and timer bags
 * for Desktop Autonomy Dock & composer modules.
 */
import { h } from '../shared/dom-kit.mjs';
import { markOwn } from './dom.mjs';

const SEND_BUTTON_SELECTOR =
  '.agy-composer-footer button[data-testid="input-send-button"]:not(:disabled), ' +
  '.agy-composer-footer button[data-testid="send-button"]:not(:disabled), ' +
  '.agy-composer-footer button[aria-label="Send"]:not(:disabled), ' +
  '.agy-composer-footer button[aria-label="Send message"]:not(:disabled), ' +
  '.agy-composer-footer button[aria-label*="发送"]:not(:disabled), ' +
  '.agy-composer-footer button[data-tooltip-id*="send"]:not([data-tooltip-id*="record"]):not([data-tooltip-id*="cancel"]):not(:disabled)';

export function getMainComposerBox(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return null;
  return (
    doc.getElementById?.('antigravity.agentSidePanelInputBox') ||
    doc.querySelector?.('[data-testid="conversation-view"] [data-testid="agent-input-box"]') ||
    null
  );
}

export function isComposerEditorEmpty(box = getMainComposerBox()) {
  const editor = box?.querySelector?.('[data-lexical-editor="true"]');
  if (!editor) return true;
  return (editor.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().length === 0;
}

export function findAgentHandleSubmit(box, maxDepth = 12) {
  if (!box) return null;
  const fk = Object.keys(box).find((k) => k.startsWith('__reactFiber$'));
  let fiber = fk ? box[fk] : null;
  for (let i = 0; i < maxDepth && fiber; i += 1) {
    const fn = fiber.memoizedProps?.handleSubmit;
    if (typeof fn === 'function') return fn;
    fiber = fiber.return;
  }
  return null;
}

export function findComposerSendButton(box, { allowFallback = false } = {}) {
  if (!box) return null;
  const direct = box.querySelector?.(SEND_BUTTON_SELECTOR) || null;
  if (direct || !allowFallback) return direct;
  const rightBtns = Array.from(box.querySelectorAll?.('.agy-composer-footer > div:last-child button') || []);
  const last = rightBtns[rightBtns.length - 1];
  if (!last || last.disabled) return null;
  const tid = last.getAttribute('data-testid') || '';
  const aria = (last.getAttribute('aria-label') || '').toLowerCase();
  if (tid === 'input-cancel-button' || tid === 'voice-start-button' || tid === 'permissions-selector-trigger') {
    return null;
  }
  if (aria.includes('record') || aria.includes('voice') || aria.includes('cancel')) return null;
  return last;
}

export function insertComposerText(box, text) {
  const editor = box?.querySelector?.('[data-lexical-editor="true"]');
  if (!box || !editor) return null;
  try {
    editor.focus();
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (sel && typeof document !== 'undefined') {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    if (typeof document !== 'undefined') {
      document.execCommand('insertText', false, text);
    }
  } catch {}
  return editor;
}

export function decodeFileUri(uri) {
  const s = String(uri || '').trim();
  if (!s) return '';
  if (!/^file:\/\//i.test(s)) return s;
  try {
    let p = decodeURIComponent(new URL(s).pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p;
  } catch {
    return '';
  }
}

export function extractWorkspaceRootFromSummary(summary) {
  if (!summary || typeof summary !== 'object') return '';
  const wsList = (summary.workspaces || []).concat(summary.trajectoryMetadata?.workspaces || []);
  for (const ws of wsList) {
    const rawUri = ws?.workspaceFolderAbsoluteUri || ws?.uri || ws;
    if (typeof rawUri === 'string' && rawUri.trim()) {
      const decoded = decodeFileUri(rawUri);
      if (decoded) return decoded;
    }
  }
  return '';
}

export function detectComposerWorkspaceRoot(cid, box = getMainComposerBox()) {
  if (!cid || !box) return '';
  const fk = Object.keys(box).find((k) => k.startsWith('__reactFiber$'));
  let cur = fk ? box[fk] : null;
  for (let d = 0; d < 32 && cur; d += 1, cur = cur.return) {
    for (let dep = cur.dependencies?.firstContext; dep; dep = dep.next) {
      const sum = dep.memoizedValue?.store?.getState?.()?.trajectorySummaries?.summaries?.[cid];
      const decoded = extractWorkspaceRootFromSummary(sum);
      if (decoded) return decoded;
    }
  }
  return '';
}

export function createBoundedMapCache(maxSize = 48) {
  const map = new Map();
  return {
    get: (key) => (key ? map.get(key) : undefined),
    has: (key) => Boolean(key && map.has(key)),
    set(key, val) {
      if (!key) return;
      if (map.has(key)) map.delete(key);
      map.set(key, val);
      if (map.size > maxSize) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    },
    delete: (key) => (key ? map.delete(key) : false),
    clear: () => map.clear(),
    get size() {
      return map.size;
    },
  };
}

export function createGenerationRpcGuard({ maxSize = 48 } = {}) {
  const cache = createBoundedMapCache(maxSize);
  let seq = 0;
  return {
    get: (key) => (key ? cache.get(key) || null : null),
    set: (key, entry) => cache.set(key, entry),
    patch(key, updater) {
      const cur = key ? cache.get(key) : null;
      if (!cur) return null;
      const next = typeof updater === 'function' ? updater(cur) : { ...cur, ...updater };
      if (next) cache.set(key, next);
      return next;
    },
    delete: (key) => cache.delete(key),
    begin(key, { force = false, ttlMs = 0, extra = null } = {}) {
      if (!key) return null;
      const prev = cache.get(key) || null;
      if (!force && prev && (prev.inFlight || (ttlMs > 0 && Date.now() - prev.ts < ttlMs))) {
        return null;
      }
      const gen = ++seq;
      cache.set(key, {
        ts: prev?.ts || 0,
        reqGen: gen,
        inFlight: true,
        data: prev?.data || null,
        ...(extra || {}),
      });
      return gen;
    },
    isCurrent(key, gen) {
      const cur = key ? cache.get(key) : null;
      return Boolean(cur && cur.reqGen === gen);
    },
    finish(key, gen, { ok = false, data, keepDataOnFail = true, patch = null } = {}) {
      const cur = key ? cache.get(key) : null;
      if (!cur || cur.reqGen !== gen) return false;
      cache.set(key, {
        ...cur,
        inFlight: false,
        ...(ok ? { data, ts: Date.now() } : keepDataOnFail ? {} : { data: null }),
        ...(patch || {}),
      });
      return true;
    },
    invalidate(key, extra = null) {
      const cur = key ? cache.get(key) : null;
      if (!cur) return;
      seq += 1;
      cache.set(key, { ...cur, reqGen: 0, inFlight: false, data: null, ...(extra || {}) });
    },
    bump: () => ++seq,
    clear() {
      seq += 1;
      cache.clear();
    },
  };
}

export function createDismissedStore(storageKey, maxItems = 120) {
  const set = new Set();
  try {
    const raw = typeof localStorage === 'object' && localStorage ? localStorage.getItem(storageKey) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const k of parsed) {
          if (typeof k === 'string' && k) set.add(k);
        }
      }
    }
  } catch {}

  function persist() {
    try {
      if (typeof localStorage !== 'object' || !localStorage) return;
      const arr = Array.from(set);
      localStorage.setItem(storageKey, JSON.stringify(arr.length > maxItems ? arr.slice(-maxItems) : arr));
    } catch {}
  }

  return {
    has: (key) => Boolean(key && set.has(key)),
    add(key) {
      if (key) set.add(key);
    },
    delete(key) {
      if (key) set.delete(key);
    },
    mark(key) {
      if (!key) return;
      set.add(key);
      persist();
    },
    persist,
  };
}

export function createTimerBag(isDisposed = () => false) {
  const named = new Map();
  const bag = new Set();
  const clear = (name) => {
    const id = named.get(name);
    if (id) {
      clearTimeout(id);
      named.delete(name);
    }
  };
  return {
    has: (name) => named.has(name),
    clear,
    schedule(name, fn, ms) {
      clear(name);
      if (isDisposed()) return 0;
      const id = setTimeout(() => {
        if (named.get(name) === id) named.delete(name);
        if (!isDisposed()) fn();
      }, ms);
      named.set(name, id);
      return id;
    },
    after(fn, ms) {
      if (isDisposed()) return 0;
      const id = setTimeout(() => {
        bag.delete(id);
        if (!isDisposed()) fn();
      }, ms);
      bag.add(id);
      return id;
    },
    wait(ms) {
      if (ms <= 0 || isDisposed()) return Promise.resolve();
      return new Promise((resolve) => {
        const id = setTimeout(() => {
          bag.delete(id);
          resolve();
        }, ms);
        bag.add(id);
      });
    },
    clearAll() {
      for (const id of named.values()) clearTimeout(id);
      named.clear();
      for (const id of bag) clearTimeout(id);
      bag.clear();
    },
  };
}

export function makeOwnEl(tag, className, text, attrs = null) {
  const props = attrs ? { ...attrs } : {};
  if (className) props.className = className;
  if (tag === 'button' && props.type === undefined) props.type = 'button';
  const el = text !== undefined && text !== null ? h(tag, props, String(text)) : h(tag, props);
  return markOwn(el);
}
