/**
 * Live Zero-Reload UI Localization Engine (i18n) & native macOS Context Menu localization.
 */
import { hasDocument, hasWindow, isArray, isCallable, isString, trimText } from '../core/env.mjs';
import {
  bindEvent, dropAttr, findAll, hasAttr, nearest, reactFiberKey, readAttr, stopEvent, unbindEvent, writeAttr,
  ATTR_AG_CJK_SCALE, ATTR_AG_I18N_IGNORE, ATTR_AG_UX_LANG, ATTR_ARIA_LABEL, ATTR_MAGA_OWN, ATTR_TESTID,
  UI_AG_CLAUDE_QUOTA_POPOVER, UI_AG_CLAUDE_RECENT_SECTION, UI_AG_LIVE_METRICS_PILL, UI_AG_LIVE_METRICS_TOOLTIP,
  UI_AG_PROJECT_ACTION_MENU, UI_AG_RECENT_ROW_MENU,
} from '../core/dom.mjs';

export function createI18nModule(rt) {
  const { FEAT, state: rtState, frame, later, cancelLater, docRoot } = rt;

  /* ==========================================================================
   * 8b. Live Zero-Reload UI Localization Engine (`i18n`, off / English by default)
   *     - Reuses upstream `ctx.dict` / `window.__ag_i18n_dict` and `window.__ag_orig_text_map`
   *     - Toggling `i18n` in Settings immediately translates or restores all native Antigravity
   *       text nodes & title/placeholder/aria-label attributes with zero page reload.
   * ========================================================================== */
  const UX_I18N_COMMON_TAGS = new Set(['CODE', 'PRE', 'KBD', 'SAMP', 'STYLE', 'SCRIPT', 'NOSCRIPT']);
  const UX_I18N_TEXT_ONLY_TAGS = new Set(['TEXTAREA', 'INPUT']);
  const UX_I18N_COMMON_IDS = new Set([
    UI_AG_LIVE_METRICS_PILL, UI_AG_LIVE_METRICS_TOOLTIP, UI_AG_CLAUDE_QUOTA_POPOVER, 'ag-claude-ux-settings-nav',
    'ag-claude-ux-settings-panel', UI_AG_CLAUDE_RECENT_SECTION, UI_AG_RECENT_ROW_MENU, UI_AG_PROJECT_ACTION_MENU,
  ]);
  const UX_I18N_TEXT_ONLY_IDS = new Set(['raw', 'swarm-title']);
  const UX_I18N_COMMON_TESTIDS = new Set([
    'user-message-content', 'planner-response-text', 'skill-scope-item-pill', 'model-selector-trigger',
    'permissions-selector-trigger',
  ]);
  const UX_I18N_TEXT_ONLY_TESTIDS = new Set(['conversation-navigator-turn']);
  const UX_I18N_BUILTIN_EXTRA_TOKENS = new Set([
    '[data-testid="permissions-selector-trigger"]', '[data-testid="model-selector-trigger"]', '[data-ag-i18n-ignore="1"]',
  ]);
  const UX_I18N_ATTR_NAMES = ['title', 'placeholder', ATTR_ARIA_LABEL];
  const UX_I18N_MIN_FLUSH_GAP_MS = 60, UX_I18N_MAX_DIRTY_ROOTS = 256, UX_I18N_SYNC_BURST_BUDGET = 2;
  const UX_I18N_SYNC_MAX_ROOTS = 8;
  let uxI18nFlushTimer = 0, uxI18nFlushRaf = 0, uxI18nFlushIdle = 0, uxI18nLastFlushTs = 0;
  let uxI18nBurstWindowTs = 0, uxI18nBurstCount = 0, uxI18nDirtyRoots = new Set();
  let uxI18nDictRef = null, uxI18nDictCi = null, uxExtraSelRaw = null;
  let uxExtraSelParsed = '';

  function hasClassWord(cls, tok) {
    let idx = cls.indexOf(tok);
    while (idx !== -1) {
      if ((idx === 0 || cls.charCodeAt(idx - 1) <= 32) && (idx + tok.length === cls.length || cls.charCodeAt(idx + tok.length) <= 32)) return true;
      idx = cls.indexOf(tok, idx + 1);
    }
    return false;
  }

  const hasAncestorTestId = (el, testId) => excludedInChain(el?.parentElement, (c) => readAttr(c, ATTR_TESTID) === testId);
  const isInHeaderOrBreadcrumb = (el) => excludedInChain(el, (c) => c.tagName === 'HEADER' || readAttr(c, ATTR_TESTID) === 'breadcrumb-segment');

  function isCommonExcludedEl(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (UX_I18N_COMMON_TAGS.has(tag)) return true;
    if (el.hasAttributes && !el.hasAttributes()) return false;
    const id = el.id;
    if (id && UX_I18N_COMMON_IDS.has(id)) return true;
    if (
      hasAttr(el, ATTR_MAGA_OWN) || hasAttr(el, 'data-markdown-root') || readAttr(el, 'data-lexical-editor') === 'true'
    ) { return true; }
    const ign = readAttr(el, ATTR_AG_I18N_IGNORE);
    if (ign !== null && ign !== undefined && ign !== '0' && ign !== 'false') return true;
    const tid = readAttr(el, ATTR_TESTID);
    if (tid && UX_I18N_COMMON_TESTIDS.has(tid)) return true;
    const cls = isString(el.className) ? el.className : '';
    if (cls && (hasClassWord(cls, 'monaco-editor') || hasClassWord(cls, 'monaco-diff-editor') || hasClassWord(cls, 'agy-user-bubble') || hasClassWord(cls, 'xterm') || (tag === 'BDI' && hasClassWord(cls, 'context-scope-mention')))) return true;
    return false;
  }

  function isTextOnlyExcludedEl(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (UX_I18N_TEXT_ONLY_TAGS.has(tag)) return true;
    if (el.hasAttributes && !el.hasAttributes()) return false;
    const id = el.id;
    if (id && UX_I18N_TEXT_ONLY_IDS.has(id)) return true;
    if (readAttr(el, 'contenteditable') === 'true') return true;
    const tid = readAttr(el, ATTR_TESTID);
    if (tid && UX_I18N_TEXT_ONLY_TESTIDS.has(tid)) return true;
    const cls = isString(el.className) ? el.className : '';
    if (cls) {
      if (cls.includes('onyx-key') || cls.includes('chat-message') || cls.includes('group/file-title') || hasClassWord(cls, 'prose') || hasClassWord(cls, 'markdown') || hasClassWord(cls, 'msg-body')) return true;
      if (tag === 'SPAN' && hasClassWord(cls, 'truncate') && hasAncestorTestId(el, 'conversation-row-sidebar')) return true;
    }
    if (tag === 'A') {
      const href = readAttr(el, 'href');
      if (href && href.startsWith('/c/') && hasAncestorTestId(el, 'conversation-row-sidebar')) return true;
    }
    return false;
  }

  function isFastI18nIgnoredEl(el) { return isCommonExcludedEl(el) || isTextOnlyExcludedEl(el); }

  function excludedInChain(node, excludes) {
    let cur = node && (node.nodeType === 1 ? node : node.parentElement);
    const body = hasDocument() ? document.body : null;
    const docEl = hasDocument() ? document.documentElement : null;
    while (cur && cur.nodeType === 1) {
      if (excludes(cur)) return true;
      if (cur === body || cur === docEl) break;
      cur = cur.parentElement;
    }
    return false;
  }

  const hasCommonExcludedInChain = node => excludedInChain(node, isCommonExcludedEl);
  const isFastI18nIgnored = node => excludedInChain(node, isFastI18nIgnoredEl);

  function getUxI18nExtraExcludeSelector() {
    const raw =
      typeof ctx !== 'undefined' && ctx?.config?.selectors?.excludeI18n ? String(ctx.config.selectors.excludeI18n).trim() : '';
    if (raw === uxExtraSelRaw) return uxExtraSelParsed;
    uxExtraSelRaw = raw;
    if (!raw) { uxExtraSelParsed = ''; return ''; }
    const isBuiltin = (s) => UX_I18N_BUILTIN_EXTRA_TOKENS.has(s.replace(/'/g, '"'));
    if (raw.includes('(')) { uxExtraSelParsed = isBuiltin(raw) ? '' : raw; return uxExtraSelParsed; }
    uxExtraSelParsed = raw.split(',').map((s) => s.trim()).filter((s) => s && !isBuiltin(s)).join(', ');
    return uxExtraSelParsed;
  }

  function hasTranslatableAttr(el) {
    return Boolean(
      el && el.nodeType === 1 && (hasAttr(el, 'title') || hasAttr(el, 'placeholder') || hasAttr(el, ATTR_ARIA_LABEL))
    );
  }

  function getUxI18nDict() {
    const d =
      (typeof ctx !== 'undefined' && ctx && ctx.dict && typeof ctx.dict === 'object' ? ctx.dict : null) ||
      (window.__ag_i18n_dict && typeof window.__ag_i18n_dict === 'object' ? window.__ag_i18n_dict : null);
    if (!d) return null;
    if (d !== uxI18nDictRef) {
      uxI18nDictRef = d;
      uxI18nDictCi = Object.create(null);
      for (const k of Object.keys(d)) { const v = d[k]; if (isString(v)) uxI18nDictCi[k.toLowerCase()] = v; }
    }
    return d;
  }

  function getOrigTextMap() {
    if (!window.__ag_orig_text_map) { window.__ag_orig_text_map = new WeakMap(); }
    return window.__ag_orig_text_map;
  }

  const lookupEphemeralNoun = (s) =>
    /^files?$/.test(s) ? '文件' : /^artifacts?$/.test(s) ? 'Artifact' : /^files?\s+and\s+artifacts?$/.test(s) ? '文件与 Artifact' : '';
  const UX_RE_EPHEMERAL_SUMMARY = (() => {
    const it = '(?:\\d+\\s+)?(?:files?|artifacts?)', grp = `(?:\\s+${it}(?:\\s+and\\s+${it})?)?`;
    const part = `(?:explored${grp}|ran\\s+(?:\\d+\\s+)?commands?|edited${grp})`;
    return new RegExp(`^${part}(?:,\\s*${part})*$`, 'i');
  })();
  const UX_RE_EPHEMERAL_COUNT = /^(explored|edited|ran)\s+(\d+)\s+(files?|artifacts?|commands?)$/i;
  const UX_RE_EPHEMERAL_SIMPLE = /^(explored|edited)(?:\s+(.+))?$/i;
  const UX_RE_EPHEMERAL_ACTIVE = /^(Editing|Reading|Listing|Searching)\s+(.+)$/;
  const UX_EPHEMERAL_VERB_MAP = { Editing: '正在编辑', Reading: '正在读取', Listing: '正在列出', Searching: '正在搜索' };
  const UX_RE_RUNNING_FOR = /^Running\s+for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
  const UX_RE_RUNNING_CMD = /^Running\s+(?!commands?\b|processes\b|for\b|\(Dev\b)(.+)$/;

  function translateUxEphemeralClause(clause) {
    const low = clause.trim().toLowerCase();
    if (low === 'ran command' || low === 'ran commands') return '已运行命令';
    const vMap = { explored: '已探索', edited: '已编辑', ran: '已运行' };
    const mSim = low.match(UX_RE_EPHEMERAL_SIMPLE);
    if (mSim) {
      if (!mSim[2]) return vMap[mSim[1]];
      const noun = lookupEphemeralNoun(mSim[2]);
      if (noun) return `${vMap[mSim[1]]}${noun[0] === 'A' ? ' ' : ''}${noun}`;
    }
    const mCount = low.match(UX_RE_EPHEMERAL_COUNT);
    if (mCount) {
      const nMap = { f: '个文件', a: '个 Artifact', c: '条命令' };
      return `${vMap[mCount[1]]} ${mCount[2]} ${nMap[mCount[3][0]]}`;
    }
    return clause.trim();
  }

  function translateUxQuotaWindow(rawWin) {
    const w = trimText(rawWin), low = w.toLowerCase();
    const fixed = { weekly: '每周', '7-day': '每周', '7d': '每周', daily: '每日', '24-hour': '每日', '24h': '每日', hourly: '每小时', '1-hour': '每小时', '1h': '每小时', monthly: '每月', '30-day': '每月', '30d': '每月' };
    if (fixed[low]) return fixed[low];
    const m = low.match(/^(\d+)\s*-?\s*(hours?|h|days?|d)$/i);
    return m ? `${m[1]} ${m[2][0] === 'h' ? '小时' : '天'}` : w;
  }

  function translateUxDurationPhrase(rawDur) {
    let s = trimText(rawDur).replace(/\.$/, '');
    if (!s) return '';
    if (/^(?:<1m|less than a minute|under a minute)$/i.test(s)) return '不到 1 分钟';
    for (const [re, rep] of [
      [/(\d+)\s*(?:days?|d)\b/gi, '$1 天'], [/(\d+)\s*(?:hours?|h)\b/gi, '$1 小时'],
      [/(\d+)\s*(?:minutes?|mins?|m)\b/gi, '$1 分钟'], [/(\d+)\s*(?:seconds?|s)\b/gi, '$1 秒'],
      [/\s*(?:,\s*(?:and\s+)?|\band\b\s*)/gi, ' '], [/\s{2,}/g, ' '],
    ]) s = s.replace(re, rep);
    return s.trim();
  }

  function uxI18nLookup(trimmed, contextEl) {
    const dict = getUxI18nDict();
    if (!dict || !trimmed) return null;
    if (isString(dict[trimmed])) return dict[trimmed];
    if (uxI18nDictCi && isString(uxI18nDictCi[trimmed.toLowerCase()])) { return uxI18nDictCi[trimmed.toLowerCase()]; }
    if (trimmed.endsWith('.')) {
      const base = trimmed.slice(0, -1);
      const hit =
        (isString(dict[base]) && dict[base]) ||
        (uxI18nDictCi && isString(uxI18nDictCi[base.toLowerCase()]) && uxI18nDictCi[base.toLowerCase()]);
      if (hit) return hit.endsWith('。') ? hit : `${hit}。`;
    }
    /* High-frequency dynamic Antigravity UI strings when runtime.js i18n is disabled */
    if (!/[A-Za-z]/.test(trimmed) || trimmed.length > 340) return null;
    let m;
    if (UX_RE_EPHEMERAL_SUMMARY.test(trimmed)) {
      return trimmed.split(/,\s*/).map((part) => translateUxEphemeralClause(part)).join('、');
    }
    if ((m = trimmed.match(UX_RE_EPHEMERAL_ACTIVE)) && !isInHeaderOrBreadcrumb(contextEl)) {
      const noun = lookupEphemeralNoun(m[2].toLowerCase()), verbZh = UX_EPHEMERAL_VERB_MAP[m[1]];
      return noun ? (/^[A-Za-z0-9]/.test(noun) ? `${verbZh} ${noun}` : `${verbZh}${noun}`) : `${verbZh} ${m[2]}`;
    }
    if ((m = trimmed.match(UX_RE_RUNNING_FOR))) return `已运行 ${m[1]}`;
    if ((m = trimmed.match(UX_RE_RUNNING_CMD)) && !isInHeaderOrBreadcrumb(contextEl)) return `正在运行 ${m[1]}`;
    for (const [re, fn] of [
      [/^(\d+)\s+files?\s+changed$/i, (m) => `${m[1]} 个文件变更`], [/^(\d+)\s+tools?$/i, (m) => `${m[1]} 个工具`],
      [/^(\d+)\s+updates?$/i, (m) => `${m[1]} 条进展`], [/^Worked\s+for\s+(.+)$/i, (m) => `已工作 ${m[1]}`],
      [/^Working\s+for\s+(.+)$/i, (m) => `正在工作 ${m[1]}`], [/^Thought\s+for\s+(.+)$/i, (m) => `已思考 ${m[1]}`],
      [/^Thinking\s+for\s+(.+)$/i, (m) => `正在思考 ${m[1]}`], [/^(\d+(?:\.\d+)?)%\s+left$/i, (m) => `${m[1]}% 剩余`],
      [/^Your Plan:\s*(.+)$/i, (m) => `当前方案：${m[1]}`],
    ]) { if ((m = trimmed.match(re))) return fn(m); }
    if ((m = trimmed.match(/^(\d+)\s+(seconds?|minutes?|hours?|days?)\s+ago$/i))) {
      return `${m[1]} ${{ s: '秒', m: '分钟', h: '小时', d: '天' }[m[2][0].toLowerCase()] || m[2]}前`;
    }
    if ((m = trimmed.match(/^You can upgrade to a higher\s+(.+?)\s+plan to receive the highest rate limits\.?$/i))) {
      return `您可以升级到更高的 ${m[1]} 方案以获取最高速率配额。`;
    }
    const padWinZh = (raw) => { const w = translateUxQuotaWindow(raw); return /^[0-9A-Za-z]/.test(w) ? ` ${w}` : w; };
    if (
      (m = trimmed.match(
        /^You have used (some|all|most|\d+(?:\.\d+)?%?) of your (.+?) limit,\s*it will (?:(fully)\s+)?refresh in (.+?)\.?$/i
      ))
    ) {
      const amt = m[1].toLowerCase(), winZh = padWinZh(m[2]), suf = `将在 ${translateUxDurationPhrase(m[4])}后${m[3] ? '完全' : ''}恢复。`;
      const pre = { all: `您的${winZh}额度已用尽，`, some: `您已使用部分${winZh}额度，`, most: `您已使用大部分${winZh}额度，` }[amt] || `您已使用 ${m[1]} 的${winZh}额度，`;
      return pre + suf;
    }
    if ((m = trimmed.match(/^You (?:haven't|have not) used any of your (.+?) limit(?:\s+yet)?\.?$/i))) {
      return `您尚未消耗${padWinZh(m[1])}额度。`;
    }
    if ((m = trimmed.match(/^You have reached your (.+?) limit(?:,\s*it will (?:(fully)\s+)?refresh in (.+?))?\.?$/i))) {
      const winZh = padWinZh(m[1]);
      if (m[3]) { return `您已达到${winZh}额度上限，将在 ${translateUxDurationPhrase(m[3])}后${m[2] ? '完全' : ''}恢复。`; }
      return `您已达到${winZh}额度上限。`;
    }
    if ((m = trimmed.match(/^Your (.+?) limit (?:will )?(?:(fully)\s+)?refresh(?:es)? in (.+?)\.?$/i))) {
      return `您的${padWinZh(m[1])}额度将在 ${translateUxDurationPhrase(m[3])}后${m[2] ? '完全' : ''}恢复。`;
    }
    if ((m = trimmed.match(/^Your (.+?) limit starts when you send your first message\.?$/i))) {
      return `您的${padWinZh(m[1])}额度将从发送第一条消息时起算。`;
    }
    if ((m = trimmed.match(/^Resets in\s+(.+)$/i))) { return `${translateUxDurationPhrase(m[1])}后重置`; }
    if ((m = trimmed.match(/^(?:Quota is )?shared across\s+(.+?)\.?$/i))) {
      return `由 ${m[1].replace(/,\s*and\s+/gi, '、').replace(/\s+and\s+/gi, ' 与 ')} 共享额度。`;
    }
    if ((m = trimmed.match(/^Show\s+(\d+)\s+breakdowns?$/i))) return `展开 ${m[1]} 项明细`;
    if ((m = trimmed.match(/^Hide\s+(?:\d+\s+)?breakdowns?$/i))) return '收起明细';
    if ((m = trimmed.match(/^Send feedback as\s+(.+)$/i))) return `以 ${m[1]} 身份发送反馈`;
    if (
      (m = trimmed.match(
        /^You have (a|\d+) conversations? in progress\.\s*Updating will (interrupt|cancel) (?:it|them),\s*and (.+?)\.?$/i
      ))
    ) {
      const cnt = m[1].toLowerCase() === 'a' ? '1' : m[1];
      if (m[2].toLowerCase() === 'interrupt') { return `当前有 ${cnt} 个对话正在运行。更新将暂时中断对话，并在更新完成后自动恢复。`; }
      return `当前有 ${cnt} 个对话正在运行。更新将取消这些对话，更新后需手动重新发起。`;
    }
    return null;
  }

  function uxRestoreAllTranslations(root) {
    const scope = root || document.body;
    if (!scope) return;
    const origMap = getOrigTextMap();
    try {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const rec = origMap.get(node);
        if (rec) { if (node.nodeValue === rec.lastVal) { node.nodeValue = rec.origRaw; } origMap.delete(node); }
      }
      const els = scope.querySelectorAll
        ? findAll(scope, UX_I18N_ATTR_NAMES.map((a) => `[data-ag-orig-${a}],[data-ag-orig-${a}-last]`).join(','))
        : [];
      for (const el of els) {
        for (const attr of UX_I18N_ATTR_NAMES) {
          const origAttr = `data-ag-orig-${attr}`, lastAttr = `${origAttr}-last`;
          if (hasAttr(el, origAttr) || hasAttr(el, lastAttr)) {
            const savedOrig = readAttr(el, origAttr), savedLast = readAttr(el, lastAttr);
            const cur = readAttr(el, attr);
            if (savedOrig !== null && (savedLast === null || cur === savedLast)) { writeAttr(el, attr, savedOrig); }
            dropAttr(el, origAttr);
            dropAttr(el, lastAttr);
          }
        }
      }
    } catch {}
  }

  function uxTranslateSubtree(root) {
    if (!root || !FEAT.i18n || rtState.disposed) return;
    if (!getUxI18nDict()) return;
    let extraCustomSel = getUxI18nExtraExcludeSelector();
    if (extraCustomSel) {
      try {
        const probe = root.nodeType === 1 ? root : root.parentElement;
        if (probe && probe.matches) probe.matches(extraCustomSel);
      } catch { extraCustomSel = ''; }
    }
    const origMap = getOrigTextMap();
    const isExcluded = (el) => {
      if (!el || el.nodeType !== 1) return true;
      if (isFastI18nIgnored(el)) return true;
      if (!extraCustomSel) return false;
      try { return Boolean(nearest(el, extraCustomSel)); } catch { return false; }
    };
    const translateAttrs = (el) => {
      for (let i = 0; i < UX_I18N_ATTR_NAMES.length; i += 1) {
        const attr = UX_I18N_ATTR_NAMES[i], cur = readAttr(el, attr);
        if (!cur) continue;
        const origAttr = `data-ag-orig-${attr}`, lastAttr = `${origAttr}-last`;
        const savedOrig = readAttr(el, origAttr), savedLast = readAttr(el, lastAttr);
        if (savedOrig !== null && savedLast === cur) continue;
        const origVal = cur, trimmed = origVal.trim();
        if (!trimmed) continue;
        const hit = uxI18nLookup(trimmed, el);
        if (isString(hit) && hit !== trimmed) {
          const nextVal = origVal.replace(trimmed, () => hit);
          if (savedOrig !== origVal) writeAttr(el, origAttr, origVal);
          writeAttr(el, lastAttr, nextVal);
          if (cur !== nextVal) writeAttr(el, attr, nextVal);
        }
      }
    };
    try {
      const translateText = (node, skipExcludeCheck = false) => {
        if (!node || node.nodeType !== 3) return;
        const p = node.parentElement;
        if (!p || (!skipExcludeCheck && isExcluded(p))) return;
        const cur = node.nodeValue;
        if (!cur) return;
        const rec = origMap.get(node);
        if (rec && rec.lastVal === cur) return;
        const origRaw = cur, trimmed = origRaw.trim();
        if (!trimmed) return;
        const hit = uxI18nLookup(trimmed, p);
        if (isString(hit) && hit !== trimmed) {
          const next = origRaw.replace(trimmed, () => hit);
          origMap.set(node, { origRaw, lastVal: next, ver: 'ux' });
          if (node.nodeValue !== next) node.nodeValue = next;
        }
      };
      if (root.nodeType === 3) { translateText(root, false); return; }
      let rootTextExcl = false;
      if (root.nodeType === 1) {
        if (hasCommonExcludedInChain(root)) return;
        if (extraCustomSel && root.closest && nearest(root, extraCustomSel)) return;
        rootTextExcl = isExcluded(root);
      }
      const walkEl = (el, textExcl) => {
        if (isCommonExcludedEl(el)) return;
        if (extraCustomSel && el.matches && el.matches(extraCustomSel)) return;
        const nextTextExcl = textExcl || isTextOnlyExcludedEl(el);
        if (hasTranslatableAttr(el)) translateAttrs(el);
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        for (let ch = el.firstChild; ch; ch = ch.nextSibling) {
          if (ch.nodeType === 3) { if (!nextTextExcl) translateText(ch, true); } else if (ch.nodeType === 1) { walkEl(ch, nextTextExcl); }
        }
      };
      if (root.nodeType === 1) { walkEl(root, rootTextExcl); } else {
        for (let ch = root.firstChild; ch; ch = ch.nextSibling) {
          if (ch.nodeType === 3) translateText(ch, false); else if (ch.nodeType === 1) walkEl(ch, false);
        }
      }
    } catch {}
  }

  function disconnectLegacyI18nObserver() {
    if (hasWindow() && window.__ag_i18n_observer) {
      try { window.__ag_i18n_observer.disconnect(); } catch {}
      window.__ag_i18n_observer = null;
    }
  }

  function flushUxI18nDirtyRoots() {
    uxI18nFlushIdle = 0; uxI18nFlushRaf = 0; uxI18nFlushTimer = 0;
    if (rtState.disposed || !FEAT.i18n || !uxI18nDirtyRoots.size) { uxI18nDirtyRoots.clear(); return; }
    const batch = uxI18nDirtyRoots;
    uxI18nDirtyRoots = new Set();
    uxI18nLastFlushTs = Date.now();
    for (const r of batch) {
      if (!r || !r.isConnected) continue;
      if (r.nodeType === 1 && UX_I18N_TEXT_ONLY_TAGS.has(r.tagName)) { if (hasCommonExcludedInChain(r.parentElement)) continue; } else if (isFastI18nIgnored(r)) { continue; }
      let covered = false, p = r.parentElement;
      while (p && p !== document.body) {
        if (batch.has(p)) { covered = true; break; }
        p = p.parentElement;
      }
      if (!covered) uxTranslateSubtree(r);
    }
  }

  function scheduleUxI18nFlush() {
    if (rtState.disposed || !FEAT.i18n || !uxI18nDirtyRoots.size || uxI18nFlushIdle || uxI18nFlushRaf || uxI18nFlushTimer) return;
    if (typeof requestIdleCallback === 'function') {
      uxI18nFlushIdle = requestIdleCallback(() => { uxI18nFlushIdle = 0; flushUxI18nDirtyRoots(); }, { timeout: 120 });
      return;
    }
    const elapsed = Date.now() - uxI18nLastFlushTs;
    if (elapsed >= UX_I18N_MIN_FLUSH_GAP_MS && typeof requestAnimationFrame === 'function') {
      uxI18nFlushRaf = isCallable(frame) ? frame(flushUxI18nDirtyRoots) : requestAnimationFrame(flushUxI18nDirtyRoots);
      return;
    }
    const delay = Math.max(16, UX_I18N_MIN_FLUSH_GAP_MS - Math.max(0, elapsed));
    uxI18nFlushTimer = isCallable(later) ? later(flushUxI18nDirtyRoots, delay) : setTimeout(flushUxI18nDirtyRoots, delay);
  }

  function stopUxI18nObserver() {
    disconnectLegacyI18nObserver();
    if (uxI18nFlushIdle) { try { cancelIdleCallback?.(uxI18nFlushIdle); } catch {} uxI18nFlushIdle = 0; }
    if (uxI18nFlushRaf) { try { cancelAnimationFrame?.(uxI18nFlushRaf); } catch {} uxI18nFlushRaf = 0; }
    if (uxI18nFlushTimer) { (isCallable(cancelLater) ? cancelLater : clearTimeout)(uxI18nFlushTimer); uxI18nFlushTimer = 0; }
    uxI18nDirtyRoots.clear();
    uxI18nLastFlushTs = uxI18nBurstWindowTs = uxI18nBurstCount = 0;
  }

  function applyUiI18nState(enabled) {
    if (docRoot) { writeAttr(docRoot, ATTR_AG_UX_LANG, enabled ? 'zh' : 'en'); }
    if (!enabled) {
      stopUxI18nObserver();
      if (document.body) uxRestoreAllTranslations(document.body);
      return;
    }
    if (document.body) { disconnectLegacyI18nObserver(); uxTranslateSubtree(document.body); }
  }

  function handleMutations(mutations) {
    if (rtState.disposed || !FEAT.i18n) return;
    let addedAny = false;
    const enqueue = (node, allowFormAttr = false) => {
      if (!node || uxI18nDirtyRoots.has(node)) return;
      if (allowFormAttr && node.nodeType === 1 && UX_I18N_TEXT_ONLY_TAGS.has(node.tagName)) {
        if (!hasTranslatableAttr(node) || hasCommonExcludedInChain(node.parentElement)) return;
      } else if (isFastI18nIgnored(node)) { return; }
      if (uxI18nDirtyRoots.size >= UX_I18N_MAX_DIRTY_ROOTS) return;
      uxI18nDirtyRoots.add(node);
      addedAny = true;
    };
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target && m.target.nodeType === 1) {
        const attr = m.attributeName;
        if (UX_I18N_ATTR_NAMES.includes(attr) &&
            readAttr(m.target, 'data-ag-orig-' + attr + '-last') !== readAttr(m.target, attr)) { enqueue(m.target, true); }
        continue;
      }
      if (m.target && isFastI18nIgnored(m.target)) continue;
      if (m.type === 'characterData' && m.target) {
        // A deferred translation writes its own mutation records after the observer callback.
        if (window.__ag_orig_text_map?.get(m.target)?.lastVal !== m.target.nodeValue) enqueue(m.target);
      } else if (m.type === 'childList') {
        for (const n of m.addedNodes) { if (n.nodeType === 1 || n.nodeType === 3) enqueue(n, n.nodeType === 1); }
      }
    }
    if (!addedAny) return;
    const now = Date.now();
    if (now - uxI18nBurstWindowTs >= UX_I18N_MIN_FLUSH_GAP_MS) { uxI18nBurstWindowTs = now; uxI18nBurstCount = 0; }
    if (
      !uxI18nFlushIdle && !uxI18nFlushRaf && !uxI18nFlushTimer && uxI18nBurstCount < UX_I18N_SYNC_BURST_BUDGET &&
      uxI18nDirtyRoots.size <= UX_I18N_SYNC_MAX_ROOTS
    ) {
      uxI18nBurstCount += 1;
      flushUxI18nDirtyRoots();
      return;
    }
    scheduleUxI18nFlush();
  }

  /* ---- Native Electron NSMenu Context Menu Localization (e.g., Pinned Conversations) ---- */
  const UX_I18N_ACC_MAP = { '\u2303': 'Control+', '\u2325': 'Alt+', '\u21e7': 'Shift+', '\u2318': 'CmdOrCtrl+', '\u23ce': 'Enter' };
  const normalizeNativeMenuAccelerator = (acc) => isString(acc) && acc ? acc.replace(/[\u2303\u2325\u21e7\u2318\u23ce]/g, (c) => UX_I18N_ACC_MAP[c]) : undefined;

  function translateNativeMenuLabel(rawLabel) {
    if (!isString(rawLabel) || !rawLabel) return rawLabel;
    const trimmed = rawLabel.trim();
    if (!trimmed) return rawLabel;
    const hit = uxI18nLookup(trimmed, null);
    if (isString(hit) && hit) return hit;
    const mGroup = trimmed.match(/^Move to Group:\s*(.+)$/i);
    if (mGroup) return `移至分组：${mGroup[1]}`;
    return rawLabel;
  }

  function resolveNativeContextMenuFromTarget(targetEl, nativeEv) {
    const startEl = targetEl && targetEl.nodeType === 1 ? targetEl : targetEl && targetEl.parentElement;
    if (!startEl) return null;
    let cur = startEl, startFiber = null;
    for (let up = 0; up < 8 && cur && !startFiber; up++, cur = cur.parentElement) {
      const fk = reactFiberKey(cur);
      if (fk && cur[fk]) startFiber = cur[fk];
    }
    if (!startFiber) return null;
    let f = startFiber;
    for (let depth = 0; depth < 16 && f; depth++, f = f.return) {
      const p = f.memoizedProps;
      if (!p || p.disabled) continue;
      if (!isCallable(p.items) && !isArray(p.items)) continue;
      const childHasCtx = Boolean(f.child && f.child.memoizedProps && isCallable(f.child.memoizedProps.onContextMenu));
      if (!childHasCtx) continue;
      let rawItems;
      try { rawItems = isCallable(p.items) ? p.items(nativeEv) : p.items; } catch { return null; }
      if (!isArray(rawItems) || rawItems.length === 0) return null;
      const valid = rawItems.some(
        (it) =>
          it &&
          (it.type === 'separator' ||
            (isString(it.label) && (isCallable(it.onClick) || isCallable(it.click) || isArray(it.items))))
      );
      if (!valid) continue;
      return { items: rawItems, onOpenChange: isCallable(p.onOpenChange) ? p.onOpenChange : null };
    }
    return null;
  }

  function buildLocalizedNativeMenuPayload(items, cbMap, prefix = 'cmi') {
    const out = [];
    for (let idx = 0; idx < items.length; idx++) {
      const d = items[idx];
      if (!d) continue;
      const id = d.id || `${prefix}-${idx}`, handler = isCallable(d.onClick) ? d.onClick : isCallable(d.click) ? d.click : null;
      if (handler) cbMap.set(id, handler);
      const entry = {
        id, label: isString(d.label) ? translateNativeMenuLabel(d.label) : d.label,
        type: d.type && d.type !== 'item' && d.type !== 'label' ? d.type : 'normal',
        checked: d.checked, disabled: d.type === 'label' ? true : d.disabled !== undefined ? Boolean(d.disabled) : d.enabled !== undefined ? !d.enabled : false,
        accelerator: normalizeNativeMenuAccelerator(d.accelerator),
      };
      if (isArray(d.items) && d.items.length) entry.submenu = buildLocalizedNativeMenuPayload(d.items, cbMap, `${id}-sub`);
      out.push(entry);
    }
    return out;
  }

  const onNativeContextMenuCapture = (e) => {
    if (rtState.disposed || !FEAT.i18n || e.altKey || !isCallable(window.electronNative?.showContextMenu)) return;
    const t = e.target, el = t?.nodeType === 1 ? t : t?.parentElement;
    if (!el?.closest || nearest(el, 'input, textarea, [contenteditable="true"], .monaco-editor, .monaco-diff-editor, .xterm, #ag-recent-row-menu, #ag-project-action-menu')) return;
    if (nearest(el, '.prose, .markdown, [data-markdown-root], [data-testid="user-message-content"]')) {
      try { if (String(window.getSelection?.() || '').trim()) return; } catch {}
    }
    const resolved = resolveNativeContextMenuFromTarget(el, e);
    if (!resolved) return;
    const cbMap = new Map(), payload = buildLocalizedNativeMenuPayload(resolved.items, cbMap);
    if (!payload.length) return;
    stopEvent(e); e.stopImmediatePropagation();
    const setOpen = (v) => { try { resolved.onOpenChange?.(v); } catch {} };
    setOpen(true);
    try {
      Promise.resolve(window.electronNative.showContextMenu(payload))
        .then((chosenId) => { if (chosenId && cbMap.has(chosenId)) try { cbMap.get(chosenId)(); } catch {} })
        .catch(() => {}).finally(() => setOpen(false));
    } catch { setOpen(false); }
  };
  bindEvent(document, 'contextmenu', onNativeContextMenuCapture, true);

  function dispose() {
    stopUxI18nObserver();
    unbindEvent(document, 'contextmenu', onNativeContextMenuCapture, true);
    if (docRoot && readAttr(docRoot, 'lang') === 'zh-CN') {
      if (rt.hadDocLang && rt.origDocLang !== null) writeAttr(docRoot, 'lang', rt.origDocLang);
      else dropAttr(docRoot, 'lang');
    }
    if (docRoot) { dropAttr(docRoot, ATTR_AG_UX_LANG); dropAttr(docRoot, ATTR_AG_CJK_SCALE); }
  }

  return { uxTranslateSubtree, applyUiI18nState, handleMutations, stopUxI18nObserver, dispose };
}
