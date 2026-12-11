/**
 * Long Code Block Folding & Sticky Headers for conversation step streams.
 * Pure-DOM (zero innerHTML/outerHTML) with descendant/text-length metric caching
 * so streaming wrapper-div code blocks never freeze below the 40-line fold threshold.
 */
import { svgEl } from '../../../studio/shared/dom-kit.mjs';

const CODE_FOLD_MIN_LINES = 40;
const CODE_FOLD_KEYS_MAX = 300;

function createCodeFoldChevronSvg() {
  return svgEl(
    'svg',
    { width: '14', height: '14', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    svgEl('path', {
      d: 'M4 6L8 10L12 6',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
  );
}

function hashTextFnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function findNativeCodeBlocks() {
  const blocks = [];
  const codeEls = document.querySelectorAll('div.code-block');
  for (const codeEl of codeEls) {
    if (codeEl.classList.contains('overflow-y-auto')) continue;
    const body = codeEl.parentElement;
    if (!body || !body.classList || !body.classList.contains('p-3')) continue;
    const wrap = body.parentElement;
    if (!wrap) continue;
    const header = wrap.firstElementChild;
    if (!header || header === body || !header.classList) continue;
    if (!header.classList.contains('min-h-7') || !header.classList.contains('border-b')) continue;
    blocks.push({ wrap, header, body, codeEl });
  }
  return blocks;
}

function findCodeBlockScrollContainer(el) {
  let cur = el ? el.parentElement : null;
  for (let i = 0; i < 25 && cur && cur !== document.documentElement; i += 1, cur = cur.parentElement) {
    if (typeof getComputedStyle === 'function') {
      const ov = getComputedStyle(cur).overflowY;
      if (ov === 'auto' || ov === 'scroll') return cur;
    }
  }
  return null;
}

export function createCodeFoldController({ FEAT, L }) {
  const codeFoldUserState = new Map();
  let codeBlockMetricCache = new WeakMap();

  function getCodeBlockMetrics(header, codeEl) {
    if (!codeEl) return { lines: 0, key: '' };
    const langEl = header && header.firstElementChild;
    const lang = langEl && langEl.textContent ? langEl.textContent.trim() : '';
    const childCount = codeEl.childNodes ? codeEl.childNodes.length : 0;
    const firstNode = codeEl.firstChild;
    const lastNode = codeEl.lastChild;
    const descCount = codeEl.getElementsByTagName ? codeEl.getElementsByTagName('*').length : 0;
    const textLen = (codeEl.textContent || '').length;
    const cached = codeBlockMetricCache.get(codeEl);
    if (
      cached &&
      cached.lang === lang &&
      cached.childCount === childCount &&
      cached.firstNode === firstNode &&
      cached.lastNode === lastNode &&
      cached.descCount === descCount &&
      cached.textLen === textLen &&
      (descCount > 0 || (firstNode && firstNode.nodeType === 3 && firstNode.nodeValue === cached.singleText))
    ) {
      return cached;
    }
    const lineNodes = codeEl.querySelectorAll('.code-line');
    const txt = codeEl.textContent || '';
    const lines = lineNodes.length > 0 ? lineNodes.length : txt ? txt.split('\n').length : 0;
    const key = `${lang}|${txt.length}|${hashTextFnv1a(txt)}`;
    const next = {
      lang,
      childCount,
      firstNode,
      lastNode,
      descCount,
      textLen,
      singleText: descCount === 0 && firstNode && firstNode.nodeType === 3 ? firstNode.nodeValue : undefined,
      lines,
      key,
    };
    codeBlockMetricCache.set(codeEl, next);
    return next;
  }

  function rememberCodeFoldState(key, stateVal) {
    if (codeFoldUserState.has(key)) codeFoldUserState.delete(key);
    codeFoldUserState.set(key, stateVal);
    if (codeFoldUserState.size > CODE_FOLD_KEYS_MAX) {
      codeFoldUserState.delete(codeFoldUserState.keys().next().value);
    }
  }

  function onCodeFoldClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const trigger = e.currentTarget;
    const wrap = trigger && trigger.closest ? trigger.closest('[data-ag-code-wrap]') : null;
    if (wrap) toggleCodeFold(wrap);
  }

  function syncSingleCodeBlock(wrap, header, codeEl) {
    if (!wrap || !header || !codeEl) return;
    if (wrap.getAttribute('data-ag-code-wrap') !== 'true') {
      wrap.setAttribute('data-ag-code-wrap', 'true');
    }
    const { lines, key } = getCodeBlockMetrics(header, codeEl);
    if (lines >= CODE_FOLD_MIN_LINES) {
      if (wrap.getAttribute('data-ag-code-long') !== 'true') {
        wrap.setAttribute('data-ag-code-long', 'true');
      }
      const collapsed = codeFoldUserState.get(key) !== 'expanded';
      const nextAttr = collapsed ? 'true' : 'false';
      if (wrap.getAttribute('data-ag-code-collapsed') !== nextAttr) {
        wrap.setAttribute('data-ag-code-collapsed', nextAttr);
      }

      let toggleBtn = header.querySelector('.ag-code-fold-toggle');
      if (!toggleBtn) {
        toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className =
          'ag-code-fold-toggle appearance-none bg-transparent border-0 p-0 cursor-pointer text-secondary-foreground hover:text-foreground transition-colors';
        toggleBtn.setAttribute('data-ag-i18n-ignore', '1');
        toggleBtn.appendChild(createCodeFoldChevronSvg());
        toggleBtn.addEventListener('click', onCodeFoldClick);
        const btnGroup =
          header.lastElementChild && header.lastElementChild !== header.firstElementChild
            ? header.lastElementChild
            : header;
        btnGroup.insertBefore(toggleBtn, btnGroup.firstChild);
      }
      const toggleLabel = collapsed ? L('展开代码', 'Expand code') : L('收起代码', 'Collapse code');
      if (toggleBtn.getAttribute('aria-label') !== toggleLabel) {
        toggleBtn.setAttribute('aria-label', toggleLabel);
      }
      if (toggleBtn.getAttribute('title') !== toggleLabel) {
        toggleBtn.setAttribute('title', toggleLabel);
      }

      let bar = null;
      for (const ch of wrap.children) {
        if (ch.classList && ch.classList.contains('ag-code-fold-bar')) {
          bar = ch;
          break;
        }
      }
      if (!bar) {
        bar = document.createElement('button');
        bar.type = 'button';
        bar.className = 'ag-code-fold-bar';
        bar.setAttribute('data-ag-i18n-ignore', '1');
        bar.addEventListener('click', onCodeFoldClick);
        wrap.appendChild(bar);
      }
      const barText = collapsed
        ? L(`展开全部 · 共 ${lines} 行`, `Show all ${lines} lines`)
        : L('收起代码', 'Collapse code');
      if (bar.textContent !== barText) {
        bar.textContent = barText;
      }
    } else {
      if (wrap.hasAttribute('data-ag-code-long')) wrap.removeAttribute('data-ag-code-long');
      if (wrap.hasAttribute('data-ag-code-collapsed')) wrap.removeAttribute('data-ag-code-collapsed');
      header.querySelectorAll('.ag-code-fold-toggle').forEach((n) => n.remove());
      for (const ch of Array.from(wrap.children)) {
        if (ch.classList && ch.classList.contains('ag-code-fold-bar')) ch.remove();
      }
    }
  }

  function toggleCodeFold(wrap) {
    const header = wrap.firstElementChild;
    const codeEl = wrap.querySelector(':scope > div.p-3 > div.code-block');
    if (!header || !codeEl) return;
    const { key } = getCodeBlockMetrics(header, codeEl);
    const nextCollapsed = wrap.getAttribute('data-ag-code-collapsed') !== 'true';
    rememberCodeFoldState(key, nextCollapsed ? 'collapsed' : 'expanded');
    syncSingleCodeBlock(wrap, header, codeEl);
    if (nextCollapsed) {
      try {
        const scroller = findCodeBlockScrollContainer(wrap);
        const minTop = scroller ? scroller.getBoundingClientRect().top : 0;
        if (wrap.getBoundingClientRect().top < minTop) {
          wrap.scrollIntoView({ block: 'start', behavior: 'auto' });
        }
      } catch {}
    }
  }

  function syncCodeBlocks() {
    if (!FEAT.codeFold) return;
    for (const { wrap, header, codeEl } of findNativeCodeBlocks()) {
      syncSingleCodeBlock(wrap, header, codeEl);
    }
  }

  function invalidateCodeBlock(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    const codeEl = el && el.closest ? el.closest('div.code-block') : null;
    if (codeEl) codeBlockMetricCache.delete(codeEl);
  }

  function teardownCodeBlocks() {
    codeBlockMetricCache = new WeakMap();
    document.querySelectorAll('[data-ag-code-wrap]').forEach((wrap) => {
      wrap.removeAttribute('data-ag-code-wrap');
      wrap.removeAttribute('data-ag-code-long');
      wrap.removeAttribute('data-ag-code-collapsed');
    });
    document.querySelectorAll('.ag-code-fold-toggle, .ag-code-fold-bar').forEach((el) => el.remove());
  }

  return {
    getCodeBlockMetrics,
    syncCodeBlocks,
    invalidateCodeBlock,
    teardownCodeBlocks,
  };
}
