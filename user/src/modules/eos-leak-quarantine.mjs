/**
 * Reversible DOM Quarantine for hallucinated `<SYSTEM_MESSAGE>` EOS role-crossover tails.
 * Zero `innerHTML`, zero MutationObserver, zero React Fiber childList breakage:
 * - Mutates `Text.nodeValue` reversibly (tracked in WeakMap, restored on expand/teardown/dispose).
 * - Hides trailing leaked elements via `data-ag-leak-tail="true"` + CSS.
 * - Appends at most one `[data-maga-own="1"]` toggle button at the end of the markdown root.
 */
import {
  findDomHallucinatedSystemTextIndex,
  isBareRoleOnlyText,
} from '../../../studio/shared/eos-leak-guard.mjs';

const ROOT_SEL = '[data-testid="planner-response-text"], [data-markdown-root]';
const EXCLUDE_ROOT_ANCESTOR_SEL = [
  '[data-testid="user-message-content"]',
  '.agy-user-bubble',
  '[data-testid="system-message-row"]',
  '[data-testid="thinking-collapsible-trigger"] + div',
  '[data-testid="tool-group-collapsible"] + div',
  '[contenteditable="true"]',
  '[data-lexical-editor="true"]',
  '[data-maga-own]',
].join(', ');
const SKIP_WALK_TAGS = new Set([
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'BLOCKQUOTE',
  'TD',
  'TH',
  'SCRIPT',
  'STYLE',
  'SVG',
  'TEXTAREA',
  'INPUT',
]);
const BR_SPLIT_OPEN_TAG_RE = /<SYSTEM_MESSAGE>[ \t]*$/i;
const BR_SPLIT_NEXT_ENVELOPE_RE =
  /^[ \t]*\[(?:Message\]\s+timestamp=\d{4}-\d{2}-\d{2}T|board\]\s+the latest message is\b)/i;
const BARE_ROLE_SUFFIX_RE = /(?:^|[\r\n])[ \t]*(?:user|system|model|assistant)[ \t]*[\r\n]*$/i;
const SOFT_ROLE_SUFFIX_RE = /(?:[。！？.!?）】\]])\s+(?:user|system|model|assistant)[ \t]*$/i;
const VISIBLE_LEAF_TAGS = new Set([
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'IMG',
  'SVG',
  'HR',
  'TABLE',
  'VIDEO',
  'CANVAS',
  'IFRAME',
]);
const BARE_ROLE_BLOCK_TAGS = new Set(['P', 'DIV']);

export function createEosLeakQuarantine({ isEnabled, L } = {}) {
  const enabledFn = typeof isEnabled === 'function' ? isEnabled : () => true;
  const loc = typeof L === 'function' ? L : (zh, en) => en ?? zh;

  let disposed = false;
  const textEdits = new WeakMap();
  const userExpanded = new WeakMap();
  const rootRecords = new WeakMap();
  const activeRoots = new Set();

  function readLogicalText(node) {
    const cur = node.nodeValue ?? '';
    const rec = textEdits.get(node);
    if (!rec) return cur;
    if (cur === rec.written) return rec.orig;
    // React overwrote nodeValue during streaming or re-render; adopt the live value.
    textEdits.delete(node);
    return cur;
  }

  function applyTrimmedText(node, orig, trimmed) {
    textEdits.set(node, { orig, written: trimmed });
    if (node.nodeValue !== trimmed) {
      node.nodeValue = trimmed;
    }
  }

  function restoreTextNode(node) {
    const rec = textEdits.get(node);
    if (!rec) return;
    if (node.nodeValue === rec.written && rec.written !== rec.orig) {
      node.nodeValue = rec.orig;
    }
    textEdits.delete(node);
  }

  function collectEligibleTextNodes(root) {
    const out = [];
    const walk = (node) => {
      for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
        if (ch.nodeType === 3) {
          out.push(ch);
        } else if (ch.nodeType === 1) {
          if (ch.hasAttribute?.('data-maga-own') || SKIP_WALK_TAGS.has(ch.tagName)) continue;
          walk(ch);
        }
      }
    };
    walk(root);
    return out;
  }

  function findBrSplitSystemEnvelopeIndex(tNode, orig) {
    if (!orig || !orig.includes('<SYSTEM_MESSAGE>')) {
      return { matched: false, index: -1 };
    }
    const openMatch = BR_SPLIT_OPEN_TAG_RE.exec(orig);
    if (!openMatch) {
      return { matched: false, index: -1 };
    }
    let seenBr = false;
    let sib = tNode.nextSibling;
    while (sib) {
      if (sib.nodeType === 1 && sib.tagName === 'BR') {
        seenBr = true;
        sib = sib.nextSibling;
        continue;
      }
      if (sib.nodeType === 3 && readLogicalText(sib).trim() === '') {
        sib = sib.nextSibling;
        continue;
      }
      break;
    }
    if (!seenBr || !sib) {
      return { matched: false, index: -1 };
    }
    let nextText = '';
    if (sib.nodeType === 3) {
      nextText = readLogicalText(sib);
    } else if (
      sib.nodeType === 1 &&
      !SKIP_WALK_TAGS.has(sib.tagName) &&
      !sib.hasAttribute?.('data-maga-own') &&
      !sib.querySelector?.('code, pre, kbd, samp, blockquote, td, th, [data-maga-own]')
    ) {
      nextText = sib.textContent || '';
    }
    if (!BR_SPLIT_NEXT_ENVELOPE_RE.test(nextText)) {
      return { matched: false, index: -1 };
    }
    let idx = openMatch.index;
    const before = orig.slice(0, idx);
    const roleTail = before.match(BARE_ROLE_SUFFIX_RE);
    if (roleTail && roleTail.index !== undefined) {
      idx = roleTail.index;
    } else {
      const softRole = before.match(SOFT_ROLE_SUFFIX_RE);
      if (softRole && softRole.index !== undefined) {
        idx = softRole.index + 1;
      }
    }
    return { matched: true, index: idx };
  }

  function findFoldBar(root) {
    for (let ch = root.firstElementChild; ch; ch = ch.nextElementSibling) {
      if (ch.classList?.contains('ag-leak-fold-bar')) return ch;
    }
    return null;
  }

  function hasRemainingVisibleContent(container, hiddenTailEls, desiredTextMap) {
    for (let ch = container.firstChild; ch; ch = ch.nextSibling) {
      if (ch.nodeType === 3) {
        const eff = desiredTextMap.has(ch) ? desiredTextMap.get(ch).trimmed : readLogicalText(ch);
        if (eff.trim().length > 0) return true;
      } else if (ch.nodeType === 1) {
        if (hiddenTailEls.has(ch) || ch.hasAttribute?.('data-maga-own')) continue;
        if (ch.tagName === 'BR') continue;
        if (VISIBLE_LEAF_TAGS.has(ch.tagName)) return true;
        if (hasRemainingVisibleContent(ch, hiddenTailEls, desiredTextMap)) return true;
      }
    }
    return false;
  }

  function countHiddenLines(chunks) {
    let total = 0;
    for (const chunk of chunks) {
      const cleaned = String(chunk || '').replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, '');
      if (!cleaned) continue;
      total += cleaned.split(/\r?\n/).length;
    }
    return Math.max(1, total);
  }

  function restoreRoot(root) {
    if (!root) return;
    const rec = rootRecords.get(root);
    if (rec) {
      for (const tNode of rec.textNodes) restoreTextNode(tNode);
      for (const el of rec.tailEls) {
        if (el.hasAttribute?.('data-ag-leak-tail')) {
          el.removeAttribute('data-ag-leak-tail');
        }
      }
      rootRecords.delete(root);
    }
    if (root.querySelectorAll) {
      root.querySelectorAll('[data-ag-leak-tail]').forEach((el) => el.removeAttribute('data-ag-leak-tail'));
      root.querySelectorAll('.ag-leak-fold-bar').forEach((el) => el.remove());
    }
    if (root.hasAttribute?.('data-ag-leak-quarantined')) {
      root.removeAttribute('data-ag-leak-quarantined');
    }
    if (root.hasAttribute?.('data-ag-leak-collapsed')) {
      root.removeAttribute('data-ag-leak-collapsed');
    }
    activeRoots.delete(root);
  }

  function syncRoot(root) {
    if (disposed || !root || !root.isConnected) return;
    const wasQuarantined = root.getAttribute('data-ag-leak-quarantined') === 'true';

    if (!wasQuarantined) {
      const rawAll = root.textContent || '';
      if (!rawAll.includes('<SYSTEM_MESSAGE>') && !rawAll.includes('not actually sent by the user')) {
        return;
      }
    }

    const textNodes = collectEligibleTextNodes(root);
    let matchNode = null;
    let matchOrig = '';
    let matchIndex = -1;

    for (const tNode of textNodes) {
      const orig = readLogicalText(tNode);
      const hit = findDomHallucinatedSystemTextIndex(orig);
      if (hit.matched) {
        matchNode = tNode;
        matchOrig = orig;
        matchIndex = hit.index;
        break;
      }
      const brHit = findBrSplitSystemEnvelopeIndex(tNode, orig);
      if (brHit.matched) {
        matchNode = tNode;
        matchOrig = orig;
        matchIndex = brHit.index;
        break;
      }
    }

    if (!matchNode) {
      if (wasQuarantined || rootRecords.has(root)) {
        restoreRoot(root);
        userExpanded.delete(root);
      }
      return;
    }

    const desiredTextMap = new Map();
    const tailEls = new Set();
    const hiddenChunks = [];

    const prefixBeforeMatch = matchOrig.slice(0, matchIndex);
    const trimmedMatch = prefixBeforeMatch.trimEnd();
    desiredTextMap.set(matchNode, { orig: matchOrig, trimmed: trimmedMatch });
    hiddenChunks.push(matchOrig.slice(matchIndex));

    // Handle `<br>`-split bare role lines immediately preceding the matched text node.
    if (prefixBeforeMatch.trim().length === 0) {
      const leadingBrs = [];
      let cursor = matchNode.previousSibling;
      while (cursor) {
        if (cursor.nodeType === 1 && cursor.tagName === 'BR') {
          leadingBrs.push(cursor);
          cursor = cursor.previousSibling;
          continue;
        }
        if (cursor.nodeType === 3 && readLogicalText(cursor).trim() === '') {
          cursor = cursor.previousSibling;
          continue;
        }
        break;
      }
      for (const br of leadingBrs) {
        tailEls.add(br);
      }
      if (cursor && cursor.nodeType === 3) {
        const prevOrig = readLogicalText(cursor);
        if (isBareRoleOnlyText(prevOrig)) {
          desiredTextMap.set(cursor, { orig: prevOrig, trimmed: '' });
          hiddenChunks.unshift(prevOrig);
          let beforeRole = cursor.previousSibling;
          while (beforeRole) {
            if (beforeRole.nodeType === 1 && beforeRole.tagName === 'BR') {
              tailEls.add(beforeRole);
              beforeRole = beforeRole.previousSibling;
              continue;
            }
            if (beforeRole.nodeType === 3 && readLogicalText(beforeRole).trim() === '') {
              beforeRole = beforeRole.previousSibling;
              continue;
            }
            break;
          }
        }
      }
    }

    // Walk up from matchNode to root, marking every following sibling in document order as leaked tail.
    let cur = matchNode;
    while (cur && cur !== root) {
      for (let sib = cur.nextSibling; sib; sib = sib.nextSibling) {
        if (sib.nodeType === 1) {
          if (sib.hasAttribute?.('data-maga-own') || sib.classList?.contains('ag-leak-fold-bar')) {
            continue;
          }
          tailEls.add(sib);
          const sibTxt = sib.textContent || '';
          if (sibTxt) hiddenChunks.push(sibTxt);
        } else if (sib.nodeType === 3) {
          const sibOrig = readLogicalText(sib);
          if (sibOrig) {
            desiredTextMap.set(sib, { orig: sibOrig, trimmed: '' });
            hiddenChunks.push(sibOrig);
          }
        }
      }
      cur = cur.parentNode;
    }

    // Hide container blocks that have zero remaining visible content before the leak.
    let topEmptyBlock = null;
    let anc = matchNode.parentElement;
    while (anc && anc !== root) {
      if (!hasRemainingVisibleContent(anc, tailEls, desiredTextMap)) {
        tailEls.add(anc);
        topEmptyBlock = anc;
        anc = anc.parentElement;
      } else {
        break;
      }
    }

    // Handle blank-line separated `<p>user</p>` immediately before an all-leaked block.
    if (topEmptyBlock) {
      const prevEl = topEmptyBlock.previousElementSibling;
      if (
        prevEl &&
        BARE_ROLE_BLOCK_TAGS.has(prevEl.tagName) &&
        !prevEl.hasAttribute?.('data-maga-own') &&
        !prevEl.querySelector?.('code, pre, kbd, samp, blockquote, img, svg, table, [data-maga-own]') &&
        isBareRoleOnlyText(prevEl.textContent || '')
      ) {
        tailEls.add(prevEl);
        hiddenChunks.unshift(prevEl.textContent || '');
      }
    }

    const hiddenLines = countHiddenLines(hiddenChunks);
    const collapsed = userExpanded.get(root) !== true;
    const prevRec = rootRecords.get(root);

    const nextTrackedTextNodes = new Set();
    if (prevRec) {
      for (const oldNode of prevRec.textNodes) {
        if (!collapsed || !desiredTextMap.has(oldNode)) {
          restoreTextNode(oldNode);
        }
      }
    }
    for (const [tNode, entry] of desiredTextMap.entries()) {
      if (collapsed) {
        applyTrimmedText(tNode, entry.orig, entry.trimmed);
        nextTrackedTextNodes.add(tNode);
      } else {
        restoreTextNode(tNode);
      }
    }

    if (prevRec) {
      for (const oldEl of prevRec.tailEls) {
        if (!tailEls.has(oldEl) && oldEl.hasAttribute?.('data-ag-leak-tail')) {
          oldEl.removeAttribute('data-ag-leak-tail');
        }
      }
    }
    for (const el of tailEls) {
      if (el.getAttribute('data-ag-leak-tail') !== 'true') {
        el.setAttribute('data-ag-leak-tail', 'true');
      }
    }

    rootRecords.set(root, { textNodes: nextTrackedTextNodes, tailEls });
    activeRoots.add(root);

    if (root.getAttribute('data-ag-leak-quarantined') !== 'true') {
      root.setAttribute('data-ag-leak-quarantined', 'true');
    }
    const nextCollapsedAttr = collapsed ? 'true' : 'false';
    if (root.getAttribute('data-ag-leak-collapsed') !== nextCollapsedAttr) {
      root.setAttribute('data-ag-leak-collapsed', nextCollapsedAttr);
    }

    let bar = findFoldBar(root);
    if (!bar) {
      bar = document.createElement('button');
      bar.type = 'button';
      bar.className = 'ag-leak-fold-bar';
      bar.setAttribute('data-maga-own', '1');
      bar.setAttribute('data-ag-i18n-ignore', '1');
      bar.addEventListener('click', (e) => {
        if (disposed) return;
        e.preventDefault();
        e.stopPropagation();
        const isCurrentlyCollapsed = root.getAttribute('data-ag-leak-collapsed') !== 'false';
        userExpanded.set(root, isCurrentlyCollapsed);
        syncRoot(root);
      });
      root.appendChild(bar);
    } else if (root.lastElementChild !== bar) {
      root.appendChild(bar);
    }

    const ariaExp = collapsed ? 'false' : 'true';
    if (bar.getAttribute('aria-expanded') !== ariaExp) {
      bar.setAttribute('aria-expanded', ariaExp);
    }
    const label = collapsed
      ? loc(
          `已自动折叠越界系统消息幻觉（约 ${hiddenLines} 行）· 点击展开`,
          `Quarantined hallucinated system tail (~${hiddenLines} ${hiddenLines === 1 ? 'line' : 'lines'}) · Show`
        )
      : loc('收起越界系统消息幻觉', 'Hide hallucinated system tail');
    if (bar.textContent !== label) {
      bar.textContent = label;
    }
  }

  function teardown() {
    for (const root of Array.from(activeRoots)) {
      restoreRoot(root);
    }
    if (typeof document !== 'undefined' && document.querySelectorAll) {
      document.querySelectorAll('[data-ag-leak-quarantined]').forEach((root) => restoreRoot(root));
      document.querySelectorAll('[data-ag-leak-tail]').forEach((el) => el.removeAttribute('data-ag-leak-tail'));
      document.querySelectorAll('.ag-leak-fold-bar').forEach((el) => el.remove());
    }
    activeRoots.clear();
  }

  function sync() {
    if (disposed) return;
    if (!enabledFn()) {
      teardown();
      return;
    }
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    for (const prevRoot of Array.from(activeRoots)) {
      if (!prevRoot || !prevRoot.isConnected) {
        activeRoots.delete(prevRoot);
      }
    }
    const candidates = document.querySelectorAll(ROOT_SEL);
    for (const root of candidates) {
      if (root.closest?.(EXCLUDE_ROOT_ANCESTOR_SEL)) continue;
      if (root.parentElement?.closest?.(ROOT_SEL)) continue;
      syncRoot(root);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    teardown();
  }

  return {
    sync,
    teardown,
    dispose,
  };
}
