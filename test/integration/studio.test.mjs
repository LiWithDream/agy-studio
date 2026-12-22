import { test } from 'node:test';
import { deepEqual, equal, ok, match, strictEqual } from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStudioBundle, CSS_BEGIN, CSS_END, PICKER_HOST_DEFINE } from '../../studio/build.mjs';
import { buildPickerShadowCss, createCapsulePickerRuntime, shortenEffortBadge, shortenModelName } from '../../desktop/modules/capsule-picker.mjs';
import { createFooterUnifiedRuntime } from '../../desktop/modules/footer-unified.mjs';
import { createResumeBannerRuntime } from '../../desktop/modules/resume-banner.mjs';
import { createSubagentFooterRuntime } from '../../desktop/modules/subagent-footer.mjs';
import { createStudioPrefsRuntime } from '../../desktop/modules/studio-prefs.mjs';
import { OWN_FOOTER_PILL_IDS, OWN_HOST_IDS, OWN_ROW1_PILL_IDS } from '../../desktop/core/dom.mjs';
import { build } from 'esbuild';
import { prepareRuntimeTemplate } from '../../core/daemon/prefs-bundle.mjs';
import { motionThemes } from '../../vendor/agy-capsule/motion_themes.mjs';
import { JSDOM } from 'jsdom';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { withDomGlobals } from '../helpers/dom.mjs';

function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const pickerBuild = await build({ entryPoints: [fileURLToPath(new URL('../../vendor/agy-capsule/model_picker.mjs', import.meta.url))], bundle: true, format: 'esm',
  write: false, define: PICKER_HOST_DEFINE });
const { syncModelPicker } = await import('data:text/javascript;base64,' + Buffer.from(pickerBuild.outputFiles[0].contents).toString('base64'));
function desktopScript(runtime, payload) {
  const desktop = readFileSync(join(REPO, 'user', 'custom.js'), 'utf8');
  return prepareRuntimeTemplate(runtime, desktop).replace('__AG_BOOT_PAYLOAD__', () => JSON.stringify(payload));
}
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
async function withPanels(env, check) {
  const docClickHandlers = [], origDocAdd = env.doc.addEventListener;
  env.doc.addEventListener = (t, fn, opts) => {
    if (t === 'click') docClickHandlers.push({ fn, capture: Boolean(opts === true || opts?.capture) });
    origDocAdd(t, fn, opts);
  };
  env.doc.removeEventListener = (t, fn) => {
    if (t === 'click') { const idx = docClickHandlers.findIndex((h) => h.fn === fn); if (idx >= 0) docClickHandlers.splice(idx, 1); }
  };
  const dispatchUserClick = (target) => {
    let stopped = false;
    const ev = { target, preventDefault() {}, stopPropagation() { stopped = true; } };
    for (const h of docClickHandlers) { if (h.capture) h.fn(ev); }
    if (!stopped) target.click();
  };
  await withGlobals(env, async () => {
    const extraKeys = ['history', 'PopStateEvent', 'requestAnimationFrame', 'cancelAnimationFrame'];
    const prevExtra = new Map(extraKeys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0); globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    globalThis.PopStateEvent = class { constructor(type, init) { this.type = type; this.state = init?.state; } };
    globalThis.history = { state: null, pushState(_st, _t, urlStr) {
      const u = new URL(urlStr, 'http://127.0.0.1'); env.loc.pathname = u.pathname; env.loc.search = u.search; env.loc.href = u.href;
    } };
    try {
      const convView = env.createEl('div'); convView.setAttribute('data-testid', 'conversation-view');
      const mainBox = env.createEl('div'); mainBox.id = 'antigravity.agentSidePanelInputBox';
      const mainFooter = env.createEl('div'); mainFooter.className = 'agy-composer-footer';
      const mainLeft = env.createEl('div'); mainLeft.append(env.createEl('button')); mainFooter.append(mainLeft); mainBox.append(mainFooter);
      convView.append(mainBox);
      return await check(convView, dispatchUserClick);
    } finally {
      for (const [key, desc] of prevExtra) { if (desc) Object.defineProperty(globalThis, key, desc); else delete globalThis[key]; }
    }
  });
}

function makeMockDomEnv({ pathname = '/c/chat-1', lang = 'en', width = 620 } = {}) {
  const listeners = new Map();
  const makeStyle = () => {
    const map = new Map();
    return { setProperty: (k, v) => map.set(k, v), removeProperty: (k) => map.delete(k), getPropertyValue: (k) => map.get(k) || '', display: '', left: '',
      bottom: '', top: '', marginLeft: '' };
  };
  function matchSimpleSelector(node, sel) {
    if (!node || node.nodeType !== 1) return false;
    let s = sel.trim();
    if (!s || s === '*') return true;
    const isFirstChild = s.includes(':first-child');
    if (isFirstChild) {
      s = s.replace(/:first-child/g, '');
      if (!node.parentElement || node.parentElement.children[0] !== node) return false;
    }
    const isFirstOfType = s.includes(':first-of-type');
    if (isFirstOfType) {
      s = s.replace(/:first-of-type/g, '');
      if (!node.parentElement) return false;
      const same = node.parentElement.children.filter((c) => c.tagName === node.tagName);
      if (same[0] !== node) return false;
    }
    const attrs = [];
    s = s.replace(/\[([^=\]]+)(?:="([^"]*)")?\]/g, (_, k, v) => { attrs.push([k, v]); return ''; });
    const ids = [];
    s = s.replace(/#([A-Za-z0-9_\\-]+)/g, (_, id) => { ids.push(id.replace(/\\/g, '')); return ''; });
    const classes = []; s = s.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => { classes.push(cls); return ''; });
    const tag = s.trim();
    if (tag && node.tagName !== tag.toUpperCase()) return false;
    for (const id of ids) if (node.id !== id) return false;
    const nodeCls = (node.className || '').split(/\s+/).filter(Boolean);
    for (const cls of classes) if (!nodeCls.includes(cls)) return false;
    for (const [k, v] of attrs) { const val = node.getAttribute(k); if (v !== undefined ? val !== v : val === null) return false; }
    return true;
  }
  function matchComplexSelector(node, sel, scopeRoot) {
    const tokens = sel.trim().split(/\s+/);
    if (!tokens.length) return false;
    let cur = node;
    let i = tokens.length - 1;
    if (!matchSimpleSelector(cur, tokens[i])) return false;
    i -= 1;
    while (i >= 0) {
      const tok = tokens[i];
      if (tok === '>') {
        i -= 1;
        const parentSel = tokens[i];
        if (parentSel === ':scope') return cur.parentElement === scopeRoot;
        cur = cur.parentElement;
        if (!cur || !matchSimpleSelector(cur, parentSel)) return false;
        i -= 1;
      } else {
        let p = cur.parentElement;
        let found = null;
        while (p) {
          if (tok === ':scope' ? p === scopeRoot : matchSimpleSelector(p, tok)) { found = p; break; }
          p = p.parentElement;
        }
        if (!found) return false;
        cur = found; i -= 1;
      }
    }
    return true;
  }
  function createEl(tag = 'div') {
    const attrs = new Map(), children = [];
    const el = { tagName: tag.toUpperCase(), nodeType: 1, parentElement: null, children, style: makeStyle(), dataset: {}, className: '', id: '', title: '',
      hidden: false, disabled: false, _text: '', _html: '', _listeners: new Map(), get classList() {
      return { add: (...cls) => {
        const set = new Set((el.className || '').split(/\s+/).filter(Boolean)); cls.forEach((c) => set.add(c)); el.className = Array.from(set).join(' ');
      }, contains: (c) => (el.className || '').split(/\s+/).includes(c) };
    }, get textContent() { if (children.length === 0) return el._text; return children.map((c) => c.textContent).join('');
    }, set textContent(v) { children.length = 0; el._text = String(v ?? ''); }, get innerHTML() { return el._html; }, set innerHTML(v) { children.length = 0;
    el._html = String(v ?? ''); }, get firstChild() { return children[0] || null; }, get nextElementSibling() {
      if (!el.parentElement) return null;
      const sibs = el.parentElement.children, idx = sibs.indexOf(el);
      return idx >= 0 && idx + 1 < sibs.length ? sibs[idx + 1] : null;
    }, get isConnected() { return true; }, setAttribute(k, v) {
      const s = String(v); attrs.set(k, s);
      if (k === 'id') el.id = s;
      if (k === 'class') el.className = s;
      if (k === 'title') el.title = s;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()); el.dataset[camel] = s;
      }
    }, getAttribute(k) {
      if (k === 'id' && el.id) return el.id;
      if (k === 'class' && el.className) return el.className;
      if (k === 'title' && el.title) return el.title;
      return attrs.has(k) ? attrs.get(k) : null;
    }, hasAttribute(k) { return attrs.has(k); }, removeAttribute(k) { attrs.delete(k); }, append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') { n.parentElement = el; children.push(n); }
      }
    }, appendChild(n) { el.append(n); return n; }, insertBefore(n, ref) {
      n.parentElement = el;
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx >= 0) children.splice(idx, 0, n); else children.push(n);
      return n;
    }, insertAdjacentElement(pos, n) {
      if (!el.parentElement) return;
      const sibs = el.parentElement.children, idx = sibs.indexOf(el); n.parentElement = el.parentElement;
      if (pos === 'afterend' && idx >= 0) sibs.splice(idx + 1, 0, n); else if (pos === 'beforebegin' && idx >= 0) sibs.splice(idx, 0, n); else sibs.push(n);
    }, insertAdjacentHTML() {}, replaceChildren(...nodes) { children.length = 0; el.append(...nodes); }, prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i--) { const n = nodes[i]; n.parentElement = el; children.unshift(n); }
    }, remove() {
      if (!el.parentElement) return;
      const idx = el.parentElement.children.indexOf(el);
      if (idx >= 0) el.parentElement.children.splice(idx, 1);
      el.parentElement = null;
    }, contains(target) { if (target === el) return true; return children.some((c) => c.contains?.(target)); }, closest(sel) {
      const list = sel.split(',').map((s) => s.trim()).filter(Boolean);
      let cur = el;
      while (cur) { if (list.some((s) => matchComplexSelector(cur, s, docEl))) return cur; cur = cur.parentElement; }
      return null;
    }, matches(sel) { return sel.split(',').some((s) => matchComplexSelector(el, s.trim(), docEl));
    }, addEventListener(type, fn) { if (!el._listeners.has(type)) el._listeners.set(type, []); el._listeners.get(type).push(fn); }, removeEventListener(type, fn) {
      const arr = el._listeners.get(type);
      if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); }
    }, click() {
      for (const fn of el._listeners.get('click') || []) { fn({ preventDefault() {}, stopPropagation() {}, target: el }); }
    }, getBoundingClientRect() { return { width, height: 30, top: 100, left: 10, right: 10 + width, bottom: 130 };
    }, querySelector(sel) { return el.querySelectorAll(sel)[0] || null; }, querySelectorAll(sel) {
      const out = [], selectors = sel.split(',').map((s) => s.trim()).filter(Boolean);
      const walk = (root) => {
        for (const ch of root.children) {
          if (selectors.some((s) => matchComplexSelector(ch, s, el))) { out.push(ch); }
          walk(ch);
        }
      };
      walk(el);
      return out;
    } };
    return el;
  }
  const docEl = createEl('html'); docEl.lang = lang; docEl.setAttribute('data-ag-ux-lang', lang);
  const body = createEl('body'), head = createEl('head'); docEl.append(head, body);
  const findById = (root, id) => {
    for (const ch of root.children) { if (ch.id === id) return ch; const hit = findById(ch, id); if (hit) return hit; }
    return null;
  };
  const doc = { documentElement: docEl, head, body, createElement: (tag) => createEl(tag), getElementById: (id) => findById(docEl, id),
    querySelector: (sel) => docEl.querySelector(sel), querySelectorAll: (sel) => docEl.querySelectorAll(sel), addEventListener: (t, fn) => { if (!listeners.has(
    t)) listeners.set(t, []); listeners.get(t).push(fn); }, removeEventListener: () => {} };
  const win = { innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  return { createEl, doc, win, loc: { pathname, search: '', href: `http://127.0.0.1${pathname}`, hash: '' } };
}

async function withGlobals({ doc, win, loc }, fn) {
  let restore;
  withDomGlobals({ after: cleanup => { restore = cleanup; } }, { window: win, document: doc, location: loc, requestAnimationFrame: () => 1,
    cancelAnimationFrame() {}, ResizeObserver: undefined, MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    getComputedStyle: () => ({ display: 'flex' }), innerWidth: 1200, innerHeight: 800 });
  try { return await fn(); } finally { restore(); }
}

test('buildStudioBundle compiles clean JS and complete CSS bundle', async () => {
  const { jsBlock, cssBlock, prefs } = await buildStudioBundle(); equal(prefs.modelEffortPicker, true);
  equal(jsBlock, readFileSync(join(REPO, 'user', 'custom.js'), 'utf8')); ok(cssBlock.startsWith(CSS_BEGIN)); ok(cssBlock.trimEnd().endsWith(CSS_END));
  for (const name of ['typography.css', 'footer-capsules.css', 'quota-popover.css', 'overview-usage.css', 'studio-settings.css']) { ok(cssBlock.includes(
    `/* --- studio/styles/${name} --- */`), `Missing ${name}`); }
});

test('shortenModelName and shortenEffortBadge handle edge cases cleanly', () => {
  equal(shortenModelName('Orchestrator', false), 'Orch'); equal(shortenModelName('Orchestrator', true), '路由');
  for (const [input, expected] of [['Gemini 4 Neon', 'Neon'], ['Google Gemini 3.1 Pro', 'Pro'], ['Claude 4.5 Sonnet', 'Sonnet'], ['OpenAI o3', 'o3']]) equal(
    shortenModelName(input), expected);
  for (const [input, expected] of [['Claude 4.5 Sonnet High', 'Sonnet High'], ['Claude Sonnet 4.5 Medium', 'Sonnet Med'], ['Claude Opus 4.6', 'Opus'], [
    'Gemini 4 Neon Extra High', 'Neon XHigh'], ['Minimal', 'Min'], ['Medium', 'Med']]) equal(shortenEffortBadge(input), expected);
  equal(shortenEffortBadge('Extra High'), 'XHigh');
});

test('buildPickerShadowCss uses inline-block on effort badges so ellipsis works', () => {
  const css = buildPickerShadowCss({ effortBarCss: '', agentEntryCss: '' }), ruleBlocks = css.match(/[^{}]+\{[^{}]*\}/g) || [];
  const effortBlocks = ruleBlocks.filter((blk) => {
    const sel = blk.slice(0, blk.indexOf('{'));
    return sel.includes('.dk-mp-effort') || sel.includes('.agy-mp-effort-short');
  });
  ok(effortBlocks.length >= 4);
  for (const blk of effortBlocks) { ok(!/display:\s*inline-flex\b/.test(blk), `Unexpected inline-flex in: ${blk}`); }
  for (const pattern of [/\.dk-mp-effort[\s\S]*?display:\s*inline-block;/, /vertical-align:\s*middle;/, /line-height:\s*17px;/,
    /text-overflow:\s*ellipsis;/]) match(css, pattern);
});

test('footer-unified maintains pure CSS context spans and caches layout signature in WeakMap', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-1', width: 620 });
  await withGlobals(env, () => {
    const footer = env.createEl('div'); footer.className = 'agy-composer-footer';
    const leftGroup = env.createEl('div'), addBtn = env.createEl('button'), ring = env.createEl('button'); ring.id = 'ag-claude-ctx-ring';
    ring.title = 'Context 4.8k / 512k (12%)'; leftGroup.append(addBtn, ring); footer.append(leftGroup); env.doc.body.append(footer);
    let ringRectCalls = 0;
    ring.getBoundingClientRect = () => { ringRectCalls += 1; return { width: 70, height: 26, top: 100, left: 20, right: 90, bottom: 126 }; };
    const rt = createFooterUnifiedRuntime(); rt.sync(); equal(ring.getAttribute('data-agy-ctx-compacting'), '0');
    equal(ring.getAttribute('data-agy-has-ratio'), 'true'); equal(ring.querySelector('.agy-ctx-full')?.textContent, '4.8k / 512k');
    equal(ring.querySelector('.agy-ctx-tight')?.textContent, '12%'); equal(footer.getAttribute('data-agy-dock-tier'), 'full'); ok(ringRectCalls >= 1);
    const callsAfterFirst = ringRectCalls; rt.sync(); equal(ringRectCalls, callsAfterFirst); ring.setAttribute('data-compact-state', 'compacting'); rt.sync();
    equal(ring.getAttribute('data-agy-ctx-compacting'), '1'); equal(ring.querySelector('.agy-ctx-full')?.textContent, 'Compacting…');
    equal(ring.querySelector('.agy-ctx-tight')?.textContent, ''); rt.dispose();
  });
});

test('subagent-footer mounts smart main pill for active/unread children, auto-retires when done, and emits tier-agnostic side-panel pills', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-a', width: 520 });
  await withGlobals(env, async () => {
    const convView = env.createEl('div'); convView.setAttribute('data-testid', 'conversation-view');
    const mainBox = env.createEl('div'); mainBox.id = 'antigravity.agentSidePanelInputBox';
    const mainFooter = env.createEl('div'); mainFooter.className = 'agy-composer-footer';
    const mainLeft = env.createEl('div'); mainLeft.append(env.createEl('button')); mainFooter.append(mainLeft); mainBox.append(mainFooter);
    convView.append(mainBox);
    const subComp = env.createEl('div'); subComp.setAttribute('data-testid', 'subagent-tab-composer');
    const subFooter = env.createEl('div'); subFooter.className = 'agy-composer-footer'; subFooter.setAttribute('data-agy-dock-tier', 'compact');
    const subLeft = env.createEl('div'); subLeft.append(env.createEl('button')); subFooter.append(subLeft); subComp.append(subFooter);
    env.doc.body.append(convView, subComp);
    env.win.__ag_last_metrics = { cascadeId: 'conv-a', stats: { children: [{ id: 'sub-1', role: 'Codebase Scout', agentName: 'scout', running: true, calls: 2,
      outTok: 200 }, { id: 'sub-2', role: 'Old Reviewer', agentName: 'worker', running: false, killed: true, calls: 1, outTok: 50 }] } };
    const rt = createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge }); rt.sync();
    const mainPill = env.doc.getElementById('agy-main-subagent-pill'); ok(mainPill); equal(mainPill.getAttribute('data-agy-sub-state'), 'running');
    equal(mainPill.querySelector('.agy-sub-name')?.textContent, 'Subagents'); equal(mainPill.querySelector('.agy-sub-count')?.textContent, '1');
    equal(mainPill.getAttribute('data-has-count'), '1'); match(mainPill.title || '', /Codebase Scout/);
    env.win.__ag_last_metrics = { cascadeId: 'conv-a', stats: { children: [{ id: 'sub-1', role: 'Codebase Scout', agentName: 'scout', running: false,
      killed: false, calls: 2, outTok: 200, lastModifiedMs: Date.now() - 1_000 }, { id: 'sub-2', role: 'Old Reviewer', agentName: 'worker', running: false,
      killed: true, calls: 1, outTok: 50 }] } };
    rt.sync(); equal(env.doc.getElementById('agy-main-subagent-pill'), null); env.loc.search = '?tab=subagent_convo__sub-1';
    env.win.__agProjectCall = async () => ({ ok: true, hasData: true, modelName: 'Claude 4.5 Sonnet', effort: 'Claude 4.5 Sonnet High', contextTokens: 24000,
      maxContextTokens: 200000, pct: 12, tps: 92, ttft: 1.4, running: true });
    rt.sync(); await new Promise((r) => setTimeout(r, 15));
    const mPill = subLeft.querySelector('[data-agy-sub-pill="model"]'), cPill = subLeft.querySelector('[data-agy-sub-pill="ctx"]');
    const sPill = subLeft.querySelector('[data-agy-sub-pill="speed"]'); ok(mPill && cPill && sPill);
    for (const [pill, selectors] of [[mPill, ['.agy-sub-mname-full', '.agy-sub-mname-short']], [cPill, ['.agy-sub-ctx-full', '.agy-sub-ctx-pct']], [sPill, [
      '.agy-sub-spd-full', '.agy-sub-spd-tight', '.agy-sub-spd-sep', '.agy-sub-spd-ttft']]]) {
      equal(pill.getAttribute('data-agy-icon-only'), null);
      for (const selector of selectors) ok(pill.querySelector(selector), selector);
    }
    equal(mPill.querySelector('.agy-sub-effort')?.textContent, 'Sonnet High'); rt.dispose();
  });
});

test('decorateModelCapsule preserves clean aria-label and wraps plain single-tier labels', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-1', lang: 'en', width: 620 });
  await withGlobals(env, () => {
    const convView = env.createEl('div'); convView.setAttribute('data-testid', 'conversation-view');
    const footer = env.createEl('div'); footer.className = 'agy-composer-footer';
    const leftGroup = env.createEl('div'), triggerWrap = env.createEl('div'), trigger = env.createEl('button');
    trigger.setAttribute('data-testid', 'model-selector-trigger'); triggerWrap.append(trigger); leftGroup.append(triggerWrap); footer.append(leftGroup);
    convView.append(footer); env.doc.body.append(convView);
    const picker = createCapsulePickerRuntime({ prefs: { modelEffortPicker: true }, labelsByLang: { en: { modelEffortPicker: 'Enhanced model capsule' }, 'zh-CN': {
      modelEffortPicker: '优化模型胶囊' } }, shadowCss: '', syncModelPicker: (root) => {
      if (!root.querySelector('button.dk-pill[data-el="modelPicker"]')) {
        const btn = env.createEl('button'); btn.className = 'dk-pill'; btn.setAttribute('data-el', 'modelPicker');
        const tw = env.createEl('span'); tw.className = 'dk-mp-text'; tw.textContent = 'OpenAI GPT-4o'; btn.append(tw); root.append(btn);
      }
    }, effortEffects: () => ({ applySidecarPrefs() {} }), motionThemes, shortenModelName, shortenEffortBadge });
    leftGroup.checkVisibility = () => true; footer.checkVisibility = () => true; leftGroup.attachShadow = undefined;
    const origCreate = env.doc.createElement;
    env.doc.createElement = (tag) => {
      const el = origCreate(tag);
      el.attachShadow = () => {
        const sr = origCreate('shadow-root'); sr.getElementById = (id) => sr.querySelector(`#${id}`); el.shadowRoot = sr;
        return sr;
      };
      return el;
    };
    picker.sync(() => {});
    const host = leftGroup.querySelector('[data-agy-picker-host="1"]'); ok(host?.shadowRoot);
    const btn = host.shadowRoot.querySelector('button.dk-pill[data-el="modelPicker"]'), nameEl = btn.querySelector('.dk-mp-name');
    const shortEl = btn.querySelector('.agy-mp-short'); equal(nameEl?.textContent, 'OpenAI GPT-4o'); equal(shortEl?.textContent, 'GPT-4o');
    equal(shortEl?.getAttribute('aria-hidden'), 'true'); equal(btn.getAttribute('aria-label'), 'Enhanced model capsule: OpenAI GPT-4o'); picker.dispose();
  });
  equal(typeof syncModelPicker, 'function');
});

test('capsule-picker avoids redundant style writes, marks data-agy-model-wrap, and skips idle sync', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-opt', lang: 'en', width: 620 });
  await withGlobals(env, () => {
    const convView = env.createEl('div'); convView.setAttribute('data-testid', 'conversation-view');
    const footer = env.createEl('div'); footer.className = 'agy-composer-footer'; footer.setAttribute('data-agy-has-row2', 'true');
    const leftGroup = env.createEl('div'), triggerWrap = env.createEl('div'), trigger = env.createEl('button');
    trigger.setAttribute('data-testid', 'model-selector-trigger'); trigger.textContent = 'Gemini 4 Neon High'; triggerWrap.append(trigger);
    leftGroup.append(triggerWrap); footer.append(leftGroup); convView.append(footer); env.doc.body.append(convView); leftGroup.checkVisibility = () => true;
    footer.checkVisibility = () => true;
    let styleSetCount = 0;
    let pickerSyncCalls = 0;
    const origCreate = env.doc.createElement;
    env.doc.createElement = (tag) => {
      const el = origCreate(tag);
      if (tag === 'style') {
        let cssVal = '';
        Object.defineProperty(el, 'textContent', { get() { return cssVal; }, set(v) { styleSetCount += 1; cssVal = String(v ?? ''); }, configurable: true });
      }
      el.attachShadow = () => {
        const sr = origCreate('shadow-root'); sr.getElementById = (id) => sr.querySelector(`#${id}`); el.shadowRoot = sr;
        return sr;
      };
      return el;
    };
    const picker = createCapsulePickerRuntime({ prefs: { modelEffortPicker: true }, labelsByLang: { en: { modelEffortPicker: 'Enhanced model capsule' }, 'zh-CN': {
      modelEffortPicker: '优化模型胶囊' } }, shadowCss: '', syncModelPicker: (root) => {
      pickerSyncCalls += 1; root._modelPicker = { setBubble() {}, dispose() { delete root._modelPicker; } };
      if (!root.querySelector('button.dk-pill[data-el="modelPicker"]')) {
        const btn = origCreate('button'); btn.className = 'dk-pill'; btn.setAttribute('data-el', 'modelPicker');
        const tw = origCreate('span'); tw.className = 'dk-mp-text'; tw.textContent = trigger.textContent; btn.append(tw); root.append(btn);
      }
    }, effortEffects: () => ({ applySidecarPrefs() {} }), motionThemes, shortenModelName, shortenEffortBadge });
    picker.sync(() => {}); equal(styleSetCount, 2); equal(pickerSyncCalls, 1); equal(triggerWrap.getAttribute('data-agy-model-wrap'), '1'); picker.sync(() => {});
    picker.sync(() => {}); equal(styleSetCount, 2); equal(pickerSyncCalls, 1); trigger.textContent = 'Claude 4.5 Sonnet Medium'; picker.sync(() => {});
    equal(pickerSyncCalls, 2); picker.dispose(); equal(triggerWrap.getAttribute('data-agy-model-wrap'), null);
  });
});

test('resume-banner marks resumed steps and caches plain messages across syncs', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-res', lang: 'en', width: 520 });
  await withGlobals(env, () => {
    const view = env.createEl('div'); view.setAttribute('data-testid', 'conversation-view');
    const normalStep = env.createEl('div'); normalStep.setAttribute('data-testid', 'user-input-step');
    const normalContent = env.createEl('div'); normalContent.setAttribute('data-testid', 'user-message-content');
    let normalReads = 0;
    Object.defineProperty(normalContent, 'textContent', { get() { normalReads += 1; return 'Optimize performance smoothly'; } });
    normalStep.append(normalContent);
    const resumedStep = env.createEl('div'); resumedStep.setAttribute('data-testid', 'user-input-step');
    const resumedContent = env.createEl('div'); resumedContent.setAttribute('data-testid', 'user-message-content');
    resumedContent.textContent = '\u2063\u200B\u2063Please resume from where the task was interrupted'; resumedStep.append(resumedContent);
    view.append(normalStep, resumedStep); env.doc.body.append(view);
    const rt = createResumeBannerRuntime(); rt.sync(); equal(normalReads, 1); equal(resumedStep.getAttribute('data-agy-resumed-step'), '1'); rt.sync(); rt.sync();
    equal(normalReads, 1); rt.dispose();
  });
});

test('subagent-footer choreographs Overview <-> Aux transitions and pre-arms 50/50 split cleanly', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-handoff', lang: 'en', width: 620 });
  await withPanels(env, async (convView, dispatchUserClick) => {
    const ovHost = env.createEl('div'); ovHost.setAttribute('data-testid', 'overview-panel-host'); ovHost.style.setProperty('--overview-panel-reserve', '336px');
    ovHost.style.setProperty('--overview-panel-gutter-reserve', '0px');
    const split = env.createEl('div'); split.setAttribute('data-testid', 'aux-pane-split');
    let resizeCalls = [];
    let dragEndCalls = 0;
    const fiberProps = { sidePanelWidth: 50, auxPaneWidthUnit: '%', onResize: (w) => { resizeCalls.push(w); fiberProps.sidePanelWidth = w;
    }, onDragEnd: () => { dragEndCalls += 1; } };
    split['__reactFiber$mock'] = { memoizedProps: fiberProps, return: null };
    const auxBtn = env.createEl('button'); auxBtn.setAttribute('data-testid', 'toggle-aux-sidebar'); auxBtn.setAttribute('aria-expanded', 'false');
    let auxClicks = 0;
    auxBtn.addEventListener('click', () => {
      auxClicks += 1;
      const open = auxBtn.getAttribute('aria-expanded') === 'true'; auxBtn.setAttribute('aria-expanded', open ? 'false' : 'true');
    });
    const ovBtn = env.createEl('button'); ovBtn.setAttribute('data-testid', 'toggle-overview-panel'); ovBtn.setAttribute('aria-pressed', 'true');
    let ovClicks = 0;
    ovBtn.addEventListener('click', () => {
      ovClicks += 1;
      const open = ovBtn.getAttribute('aria-pressed') === 'true'; ovBtn.setAttribute('aria-pressed', open ? 'false' : 'true');
    });
    env.doc.body.append(convView, ovHost, split, auxBtn, ovBtn);
    env.win.__ag_last_metrics = { cascadeId: 'conv-handoff', stats: { children: [{ id: 'sub-1', agentName: 'Explorer', running: true }] } };
    const rt = createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge }); rt.sync(); equal(resizeCalls.length, 0);
    equal(dragEndCalls, 0); ok(env.doc.getElementById('agy-main-subagent-pill')); rt.openSubagent('sub-1', 'Explorer');
    equal(ovHost.getAttribute('data-agy-panel-handoff'), 'ov-to-aux-closing'); equal(ovHost.style.getPropertyValue('--agy-hold-ov-reserve'), '336px');
    equal(env.doc.documentElement.getAttribute('data-agy-panel-handoff'), null);
    equal(env.doc.documentElement.style.getPropertyValue('--agy-hold-ov-reserve'), ''); equal(ovClicks, 1); equal(ovBtn.getAttribute('aria-pressed'), 'false');
    equal(auxClicks, 0); equal(dragEndCalls, 0); equal(resizeCalls.length, 0); await new Promise((r) => setTimeout(r, 150));
    equal(ovHost.getAttribute('data-agy-panel-handoff'), 'ov-to-aux-opening'); equal(env.doc.documentElement.getAttribute('data-agy-panel-handoff'), null);
    equal(env.loc.search, '?tab=subagent_convo__sub-1'); equal(auxClicks, 1); equal(auxBtn.getAttribute('aria-expanded'), 'true'); equal(dragEndCalls, 0);
    equal(resizeCalls.length, 0); await new Promise((r) => setTimeout(r, 530)); equal(ovHost.getAttribute('data-agy-panel-handoff'), null);
    equal(ovHost.style.getPropertyValue('--agy-hold-ov-reserve'), ''); equal(env.doc.documentElement.getAttribute('data-agy-panel-handoff'), null);
    const ovClicksBefore = ovClicks, auxClicksBefore = auxClicks; dispatchUserClick(ovBtn); equal(ovClicks, ovClicksBefore);
    equal(ovHost.getAttribute('data-agy-panel-handoff'), 'aux-to-ov-closing'); equal(ovHost.style.getPropertyValue('--agy-hold-ov-reserve'), '336px');
    equal(env.doc.documentElement.getAttribute('data-agy-panel-handoff'), null); equal(auxClicks, auxClicksBefore + 1);
    equal(auxBtn.getAttribute('aria-expanded'), 'false'); await new Promise((r) => setTimeout(r, 270)); equal(ovClicks, ovClicksBefore + 1);
    equal(ovBtn.getAttribute('aria-pressed'), 'true'); await new Promise((r) => setTimeout(r, 310)); equal(ovHost.getAttribute('data-agy-panel-handoff'), null);
    equal(ovHost.style.getPropertyValue('--agy-hold-ov-reserve'), ''); equal(env.doc.documentElement.getAttribute('data-agy-panel-handoff'), null); rt.dispose();
    fiberProps.sidePanelWidth = 34; ovBtn.setAttribute('aria-pressed', 'false'); auxBtn.setAttribute('aria-expanded', 'false');
    const rt2 = createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge }); rt2.sync(); deepEqual(resizeCalls, [50]);
    equal(dragEndCalls, 0); rt2.dispose();
  });
});

test('subagent-footer opens Overview by default and restores previous Overview state on side-panel close', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-default', lang: 'en', width: 620 });
  await withPanels(env, async (convView, dispatchUserClick) => {
    const s2Value = { breakpoint: 'medium', presentation: 'inline', cascadeId: 'conv-default', hydrated: true, isOpen: false, isPanelVisible: false };
    const ovHost = env.createEl('div'); ovHost.setAttribute('data-testid', 'overview-panel-host');
    ovHost['__reactFiber$ov'] = { memoizedProps: { value: s2Value }, return: null };
    const split = env.createEl('div'); split.setAttribute('data-testid', 'aux-pane-split');
    split['__reactFiber$split'] = { memoizedProps: { sidePanelWidth: 50, auxPaneWidthUnit: '%', onResize() {} }, return: null };
    const auxBtn = env.createEl('button'); auxBtn.setAttribute('data-testid', 'toggle-aux-sidebar'); auxBtn.setAttribute('aria-expanded', 'false');
    auxBtn.addEventListener('click', () => {
      const open = auxBtn.getAttribute('aria-expanded') === 'true'; auxBtn.setAttribute('aria-expanded', open ? 'false' : 'true');
    });
    const ovBtn = env.createEl('button'); ovBtn.setAttribute('data-testid', 'toggle-overview-panel'); ovBtn.setAttribute('aria-pressed', 'false');
    ovBtn.addEventListener('click', () => {
      const open = ovBtn.getAttribute('aria-pressed') === 'true'; ovBtn.setAttribute('aria-pressed', open ? 'false' : 'true');
    });
    env.doc.body.append(convView, ovHost, split, auxBtn, ovBtn);
    env.win.__ag_last_metrics = { cascadeId: 'conv-default', stats: { children: [{ id: 'sub-1', agentName: 'Explorer', running: true }] } };
    const rt = createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge }); rt.sync(); equal(ovBtn.getAttribute('aria-pressed'), 'true');
    dispatchUserClick(ovBtn); await new Promise((r) => setTimeout(r, 20)); rt.sync(); rt.sync(); equal(ovBtn.getAttribute('aria-pressed'), 'false');
    dispatchUserClick(ovBtn); await new Promise((r) => setTimeout(r, 20)); equal(ovBtn.getAttribute('aria-pressed'), 'true'); rt.openSubagent('sub-1', 'Explorer');
    await new Promise((r) => setTimeout(r, 150)); equal(auxBtn.getAttribute('aria-expanded'), 'true'); equal(ovBtn.getAttribute('aria-pressed'), 'false');
    await new Promise((r) => setTimeout(r, 520)); rt.openSubagent('sub-1', 'Explorer'); equal(auxBtn.getAttribute('aria-expanded'), 'false');
    await new Promise((r) => setTimeout(r, 290)); equal(ovBtn.getAttribute('aria-pressed'), 'true'); await new Promise((r) => setTimeout(r, 320));
    dispatchUserClick(ovBtn); await new Promise((r) => setTimeout(r, 20)); equal(ovBtn.getAttribute('aria-pressed'), 'false');
    rt.openSubagent('sub-1', 'Explorer'); await new Promise((r) => setTimeout(r, 40)); equal(auxBtn.getAttribute('aria-expanded'), 'true');
    rt.openSubagent('sub-1', 'Explorer'); await new Promise((r) => setTimeout(r, 320)); equal(ovBtn.getAttribute('aria-pressed'), 'false');
    s2Value.breakpoint = 'small'; s2Value.cascadeId = 'conv-small'; env.loc.pathname = '/c/conv-small'; env.loc.href = 'http://127.0.0.1/c/conv-small';
    env.win.__ag_last_metrics = { cascadeId: 'conv-small', stats: { children: [{ id: 'sub-2', agentName: 'Planner', running: false }] } };
    rt.sync(); equal(ovBtn.getAttribute('aria-pressed'), 'false'); s2Value.breakpoint = 'medium'; s2Value.cascadeId = 'conv-default-2';
    env.loc.pathname = '/c/conv-default-2'; env.loc.href = 'http://127.0.0.1/c/conv-default-2';
    env.win.__ag_last_metrics = { cascadeId: 'conv-default-2', stats: { children: [{ id: 'sub-3', agentName: 'Verifier', running: false }] } };
    rt.sync(); equal(ovBtn.getAttribute('aria-pressed'), 'true'); rt.dispose();
  });
});

test('Gemini 4 Neon defaults to High thinking effort across picker rows and fallback selector', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-neon', lang: 'en', width: 620 });
  const enhanceEl = (el, rootRef) => {
    Object.defineProperty(el, 'firstElementChild', { get: () => el.children[0] || null, configurable: true });
    Object.defineProperty(el, 'lastElementChild', { get: () => el.children[el.children.length - 1] || null, configurable: true });
    el.after = (...nodes) => {
      if (!el.parentElement) return;
      const sibs = el.parentElement.children;
      let idx = sibs.indexOf(el);
      for (const n of nodes) { n.parentElement = el.parentElement; if (idx >= 0) sibs.splice(++idx, 0, n); else sibs.push(n); }
    };
    const origClassList = el.classList;
    Object.defineProperty(el, 'classList', { get: () => ({ add: origClassList.add, contains: origClassList.contains, remove: (...cls) => {
      const rm = new Set(cls); el.className = (el.className || '').split(/\s+/).filter((c) => c && !rm.has(c)).join(' ');
    }, toggle: (c, force) => {
      const has = origClassList.contains(c), want = force === undefined ? !has : Boolean(force);
      if (want) origClassList.add(c); else {
        const next = (el.className || '').split(/\s+/).filter((x) => x && x !== c); el.className = next.join(' ');
      }
      return want;
    } }), configurable: true });
    el.getRootNode = () => rootRef; el.focus = () => {}; el.hidePopover = () => {}; el.observe = () => {};
    return el;
  };
  await withGlobals(env, () => {
    const prevMatchMedia = globalThis.matchMedia; env.win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.matchMedia = env.win.matchMedia;
    const footer = env.createEl('div'), leftGroup = env.createEl('div'), root = enhanceEl(env.createEl('div'), null);
    root.getRootNode = () => root;
    const origCreate = env.doc.createElement;
    env.doc.createElement = (tag) => {
      const el = enhanceEl(origCreate(tag), root);
      const desc = Object.getOwnPropertyDescriptor(el, 'innerHTML') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'innerHTML');
      Object.defineProperty(el, 'innerHTML', { get: () => el._html, set: (v) => {
        const html = String(v ?? ''); el._html = html; el.children.length = 0;
        if (html.includes('ces-ag-effort-row')) {
          const row = enhanceEl(origCreate('div'), root); row.className = 'ces-ag-effort-row';
          const head = enhanceEl(origCreate('div'), root); head.className = 'ces-ag-effort-head';
          head.append(enhanceEl(origCreate('span'), root), enhanceEl(origCreate('span'), root));
          const inline = enhanceEl(origCreate('div'), root); inline.className = 'ces-inline'; row.append(head, inline); el.append(row);
        }
      }, configurable: true });
      return el;
    };
    try {
      const trigger = env.createEl('button'); trigger.setAttribute('data-testid', 'model-selector-trigger');
      const modelOptions = [{ label: 'Claude 4.5 Sonnet (Medium)', modelId: 'claude-4-5-sonnet-med', value: 1 }, { label: 'Gemini 4 Neon (Low)',
        modelId: 'gemini-4-neon-low', value: 2 }, { label: 'Gemini 4 Neon (Medium)', modelId: 'gemini-4-neon-med', value: 3 }, { label: 'Gemini 4 Neon (High)',
        modelId: 'gemini-4-neon-high', value: 4 }, { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 5 }, { label: 'GPT-5 (Low)',
        modelId: 'gpt-5-low', value: 6 }, { label: 'GPT-5 (Medium)', modelId: 'gpt-5-med', value: 7 }, { label: 'GPT-5 (High)', modelId: 'gpt-5-high', value: 8 }];
      trigger['__reactFiber$m'] = { memoizedProps: { placement: 'footer', conversationId: 'conv-neon', selectedModel: modelOptions[0], modelOptions,
        setSelectedModel() {} }, return: null };
      footer.append(leftGroup, trigger); leftGroup.append(root); env.doc.body.append(footer);
      syncModelPicker(root, footer, { modelEffortPicker: true, showEffortBar: true }, {}, () => leftGroup);
      const rows = root.querySelectorAll('button.dk-model-row'), neonRow = rows.find((r) => r.dataset.family === 'Gemini 4 Neon');
      const gptRow = rows.find((r) => r.dataset.family === 'GPT-5'); equal(neonRow?.dataset.label, 'Gemini 4 Neon (High)');
      equal(gptRow?.dataset.label, 'GPT-5 (Medium)');
      syncModelPicker(root, footer, { modelEffortPicker: true, showEffortBar: true, defaultTierByFamily: { 'Gemini 4 Neon': 'low', 'GPT-5': 'high' } }, {},
        () => leftGroup);
      const updatedRows = root.querySelectorAll('button.dk-model-row');
      equal(updatedRows.find((r) => r.dataset.family === 'Gemini 4 Neon')?.dataset.label, 'Gemini 4 Neon (Low)');
      equal(updatedRows.find((r) => r.dataset.family === 'GPT-5')?.dataset.label, 'GPT-5 (High)'); root._modelPicker?.dispose?.();
    } finally { if (prevMatchMedia === undefined) delete globalThis.matchMedia; else globalThis.matchMedia = prevMatchMedia; }
  });
});

test('sanitizeStudioPrefs, loadStudioPrefs & saveStudioPrefs validate enums, defaults and support reset', async () => {
  const daemon = await import('../../core/daemon.mjs');
  const dir = fixtureDir('agy-studio-prefs-');
  try {
    const studioFile = join(dir, 'studio-prefs.json'), initial = daemon.loadStudioPrefs({ studioPrefsFile: studioFile });
    expectFields(initial, { customizeModelList: false, hiddenModels: [], effortTheme: 'auto', claudeTheme: 'matrix' });
    equal(initial.defaultTierByFamily['Gemini 4 Neon'], 'high'); equal(initial.hideThinkingProse, true);
    const saved = daemon.saveStudioPrefs({ hideThinkingProse: false, motionLevel: 'reduced', overviewUsageDefaultPeriod: 'week', defaultTierByFamily: {
      'Gemini 4 Neon': 'high', 'Claude Opus 5.5': 'HIGH', Invalid: 'nope' } }, { studioPrefsFile: studioFile });
    equal(saved.ok, true);
    expectFields(saved.prefs, { hideThinkingProse: false, motionLevel: 'reduced', overviewUsageDefaultPeriod: 'week', defaultTierByFamily: {
      'Gemini 4 Neon': 'high', 'Claude Opus 5.5': 'high' } });
    const sanitized = daemon.sanitizeStudioPrefs({ effortTheme: 'bogus', motionLevel: 'invalid', hiddenModels: ['A', 123, 'A', 'B'] });
    expectFields(sanitized, { effortTheme: 'auto', motionLevel: 'full', hiddenModels: ['A', 'B'] });
    const resetRes = daemon.saveStudioPrefs({ reset: true }, { studioPrefsFile: studioFile }); equal(resetRes.ok, true);
    expectFields(resetRes.prefs, { hideThinkingProse: true, hiddenModels: [], motionLevel: 'full' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('studio-settings drawer clears Windows topbar using --agy-drawer-top without affecting macOS 48px', async () => {
  const { createStudioSettingsRuntime } = await import('../../desktop/modules/studio-settings.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div data-testid="overview-panel-host"></div></body></html>', { url: 'http://127.0.0.1/c/conv-drawer-top' });
  const keys = ['window', 'document', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = dom.window;
  globalThis.document = dom.window.document; globalThis.location = dom.window.location;
  try {
    const doc = dom.window.document, host = doc.querySelector('[data-testid="overview-panel-host"]');
    host.getBoundingClientRect = () => ({ left: 257, top: 70, right: 1912, bottom: 1024, width: 1655, height: 954 });
    const studioPrefs = { get: () => ({ motionLevel: 'off', defaultTierByFamily: {}, hiddenModels: [] }), getBaseState: () => ({ modules: {} }),
      getModelCatalog: () => ({ executors: [], planners: [], families: [] }), getHostPref: () => 0, getStepStreamMode: () => 'compact',
      subscribe: () => () => {} };
    const rt = createStudioSettingsRuntime({ studioPrefs }); rt.openDrawer();
    const drawer = doc.getElementById('agy-maga-settings-drawer'); equal(drawer.style.getPropertyValue('--agy-drawer-top'), '78px');
    equal(doc.body.getAttribute('data-agy-maga-settings-open'), '1'); equal(doc.documentElement.getAttribute('data-agy-maga-settings-open'), null);
    rt.closeDrawer({ restore: false }); equal(doc.body.getAttribute('data-agy-maga-settings-open'), null);
    host.getBoundingClientRect = () => ({ left: 257, top: 40, right: 1912, bottom: 1024, width: 1655, height: 984 });
    rt.openDrawer(); equal(drawer.style.getPropertyValue('--agy-drawer-top'), '48px'); rt.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('studio-prefs getModelCatalog sorts executor & planner tiers monotonically (XHigh before High) including cached fallback', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-cat', lang: 'zh', width: 720 });
  const prevLS = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), storeMap = new Map();
  globalThis.localStorage = { getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null), setItem: (k, v) => { storeMap.set(k, String(v)); },
    removeItem: (k) => { storeMap.delete(k); } };
  await withGlobals(env, () => {
    let prefsRt;
    try {
      const trigger = env.createEl('button'); trigger.setAttribute('data-testid', 'model-selector-trigger');
      const modelOptions = [{ label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', value: 1532 }, { label: 'Gemini 4 Neon (XHigh)',
        modelId: 'gemini-4-neon-xhigh', value: 1533 }, { label: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-high', value: 1603 }, {
        label: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen-xhigh', value: 1604 }, { label: 'Gemini 4 Hydrogen (Medium)',
        modelId: 'gemini-4-hydrogen-medium', value: 1602 }, { label: 'Gemini 4 Hydrogen (Low)', modelId: 'gemini-4-hydrogen-low', value: 1601 }, {
        label: 'Claude 4.5 Sonnet (Medium)', modelId: 'claude-4-5-sonnet-medium', value: 1702 }, { label: 'Claude 4.5 Sonnet (High)',
        modelId: 'claude-4-5-sonnet-high', value: 1703 }, { label: 'Claude 4.5 Sonnet (Low)', modelId: 'claude-4-5-sonnet-low', value: 1701 }];
      const orchestratorPlanners = [{ label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', value: 1532 }, { label: 'Gemini 4 Neon (XHigh)',
        modelId: 'gemini-4-neon-xhigh', value: 1533 }, { label: 'Gemini 4 Neon (Low)', modelId: 'gemini-4-neon-low', value: 1530 }];
      trigger.__reactFiber$test = { memoizedProps: { setSelectedModel() {}, modelOptions, orchestratorPlanners }, return: null };
      env.doc.body.append(trigger); prefsRt = createStudioPrefsRuntime({});
      const cat = prefsRt.getModelCatalog();
      deepEqual(cat.executors.map((e) => e.label), ['Gemini 4 Neon (High)', 'Gemini 4 Hydrogen (XHigh)', 'Gemini 4 Hydrogen (High)', 'Gemini 4 Hydrogen (Medium)',
        'Gemini 4 Hydrogen (Low)', 'Claude 4.5 Sonnet (High)', 'Claude 4.5 Sonnet (Medium)', 'Claude 4.5 Sonnet (Low)']);
      deepEqual(cat.planners.map((p) => p.label), ['Gemini 4 Neon (XHigh)', 'Gemini 4 Neon (High)', 'Gemini 4 Neon (Low)']);
      const hyd = cat.families.find((f) => f.name === 'Gemini 4 Hydrogen'); deepEqual(hyd?.items.map((i) => i.tier), ['low', 'medium', 'high', 'xhigh']);
      trigger.remove();
      globalThis.localStorage.setItem('agy_studio_model_catalog_v1', JSON.stringify({ families: [{ name: 'Gemini 4 Hydrogen', displayName: 'Gemini 4 Hydrogen',
        isMultiTier: true, items: [{ label: 'Gemini 4 Hydrogen (High)', tier: 'high', value: 1603 }, { label: 'Gemini 4 Hydrogen (XHigh)', tier: 'xhigh',
        value: 1604 }, { label: 'Gemini 4 Hydrogen (Low)', tier: 'low', value: 1601 }] }], planners: [{ label: 'Gemini 4 Neon (High)', value: 1532 }, {
        label: 'Gemini 4 Neon (XHigh)', value: 1533 }], executors: [{ label: 'Gemini 4 Hydrogen (High)', value: 1603 }, { label: 'Gemini 4 Hydrogen (XHigh)',
        value: 1604 }, { label: 'Gemini 4 Hydrogen (Medium)', value: 1602 }] }));
      const cachedCat = prefsRt.getModelCatalog();
      deepEqual(cachedCat.executors.map((e) => e.label), ['Gemini 4 Hydrogen (XHigh)', 'Gemini 4 Hydrogen (High)', 'Gemini 4 Hydrogen (Medium)']);
      deepEqual(cachedCat.planners.map((p) => p.label), ['Gemini 4 Neon (XHigh)', 'Gemini 4 Neon (High)']);
      deepEqual(cachedCat.families[0].items.map((i) => i.tier), ['low', 'high', 'xhigh']);
    } finally {
      prefsRt?.dispose?.();
      if (prevLS) Object.defineProperty(globalThis, 'localStorage', prevLS); else delete globalThis.localStorage;
    }
  });
});

test('subagent-footer, resume-banner and footer-unified recognize data-ag-ux-lang="zh" for Chinese i18n', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-zh', lang: 'zh', width: 720 }), resumeRt = createResumeBannerRuntime({});
  const footerRt = createFooterUnifiedRuntime({}), origDocEl = env.doc.documentElement; origDocEl.setAttribute('data-ag-ux-lang', 'zh');
  const extraKeys = ['CustomEvent', 'history', 'PopStateEvent'], prevExtra = new Map();
  for (const k of extraKeys) prevExtra.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  await withGlobals(env, async () => {
    try {
      const mainBox = env.createEl('div'); mainBox.id = 'antigravity.agentSidePanelInputBox';
      const footer = env.createEl('div'); footer.className = 'agy-composer-footer';
      const leftGroup = env.createEl('div'), addBtn = env.createEl('button'); leftGroup.append(addBtn); footer.append(leftGroup); mainBox.append(footer);
      const subComp = env.createEl('div'); subComp.setAttribute('data-testid', 'subagent-tab-composer');
      const subFooter = env.createEl('div'); subFooter.className = 'agy-composer-footer';
      const subLeft = env.createEl('div'); subLeft.append(env.createEl('button')); subFooter.append(subLeft); subComp.append(subFooter);
      env.doc.body.append(mainBox, subComp); env.loc.search = '?tab=subagent_convo__c1';
      env.win.__ag_last_metrics = { cascadeId: 'conv-zh', stats: { children: [{ id: 'c1', role: 'Explorer', agentName: 'scout', running: true, calls: 1,
        outTok: 100 }] } };
      env.win.__agProjectCall = async () => ({ ok: true, hasData: true, modelName: 'Gemini 4 Neon', contextTokens: 10000, maxContextTokens: 512000, pct: 2,
        running: true });
      const subRt = createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge });
      subRt.sync(); await new Promise((r) => setTimeout(r, 15));
      const mainSubPill = env.doc.getElementById('agy-main-subagent-pill'); ok(mainSubPill); match(mainSubPill.title, /子代理/);
      const cPill = subLeft.querySelector('[data-agy-sub-pill="ctx"]'), sPill = subLeft.querySelector('[data-agy-sub-pill="speed"]');
      ok(cPill && sPill); match(cPill.title, /子代理上下文/); match(sPill.querySelector('.agy-sub-spd-full')?.textContent || '', /生成中…/); subRt.dispose();
      const ring = env.createEl('button'); ring.id = 'ag-claude-ctx-ring'; ring.setAttribute('data-compact-state', 'compacting'); leftGroup.append(ring);
      footerRt.sync(); equal(ring.querySelector('.agy-ctx-full')?.textContent, '压缩中…');
      const step = env.createEl('div'); step.setAttribute('data-testid', 'user-input-step');
      const content = env.createEl('div'); content.setAttribute('data-testid', 'user-message-content');
      content.textContent = '\u2063\u200B\u2063Please resume from where the task was interrupted'; step.append(content);
      const convView = env.createEl('div'); convView.setAttribute('data-testid', 'conversation-view'); convView.append(step); env.doc.body.append(convView);
      resumeRt.sync(); equal(step.getAttribute('data-agy-resumed-label'), '已从中断处继续'); resumeRt.dispose(); footerRt.dispose();
    } finally {
      for (const k of extraKeys) {
        const desc = prevExtra.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
      }
    }
  });
});

test('capsule-picker mounts MAGA capsule in Project Detail composer, uses downward popover near top, and tears down on close', async () => {
  const realSyncModelPicker = syncModelPicker, env = makeMockDomEnv({ pathname: '/projects', lang: 'en', width: 1200 });
  await withGlobals(env, () => {
    const pv = env.createEl('section'); pv.id = 'ag-claude-projects-view'; pv.setAttribute('data-open', 'true');
    const right = env.createEl('div'); right.className = 'ag-pd-composer-right'; right.checkVisibility = () => true;
    const pdBtn = env.createEl('button'); pdBtn.id = 'ag-pd-model-btn'; pdBtn.setAttribute('data-ag-pd-model-trigger', 'true');
    pdBtn.textContent = 'Claude Opus 5.5 Medium';
    const sendBtn = env.createEl('button'); sendBtn.className = 'ag-pd-send-btn'; right.append(pdBtn, sendBtn); pv.append(right); env.doc.body.append(pv);
    const origCreate = env.doc.createElement;
    env.doc.createElement = (tag) => {
      const el = origCreate(tag);
      el.attachShadow = () => {
        const sr = origCreate('shadow-root'); sr.getElementById = (id) => sr.querySelector(`#${id}`); el.shadowRoot = sr;
        return sr;
      };
      return el;
    };
    const picker = createCapsulePickerRuntime({ prefs: { modelEffortPicker: true, showEffortBar: true, customizeModelList: true, hiddenModels: ['Gemini 4 Argon'],
      claudeTheme: 'matrix' }, labelsByLang: { en: { modelEffortPicker: 'Enhanced model capsule', effortLevel: 'Effort level' }, 'zh-CN': {
      modelEffortPicker: '优化模型胶囊', effortLevel: '思考强度' } }, shadowCss: '', syncModelPicker: (root) => {
      if (!root.querySelector('button.dk-pill[data-el="modelPicker"]')) {
        const btn = env.createEl('button'); btn.className = 'dk-pill'; btn.setAttribute('data-el', 'modelPicker');
        const tw = env.createEl('span'); tw.className = 'dk-mp-text'; tw.textContent = pdBtn.textContent; btn.append(tw); root.append(btn);
      }
    }, effortEffects: () => ({ applySidecarPrefs() {} }), motionThemes, shortenModelName, shortenEffortBadge });
    picker.sync(() => {});
    const host = right.querySelector('[data-agy-pd-picker-host="1"]'); ok(host?.shadowRoot); equal(host.id || '', '');
    equal(pdBtn.getAttribute('data-agy-model-wrap'), '1');
    const capBtn = host.shadowRoot.querySelector('button.dk-pill[data-el="modelPicker"]');
    equal(capBtn?.querySelector('.dk-mp-name')?.textContent, 'Claude Opus 5.5 Medium'); pv.setAttribute('data-open', 'false'); picker.sync(() => {});
    equal(right.querySelector('[data-agy-pd-picker-host="1"]'), null); equal(pdBtn.getAttribute('data-agy-model-wrap'), null); picker.dispose();
  });
  const dom = new JSDOM('<!doctype html><html><body><div id="ag-claude-projects-view" data-open="true"><div class="ag-pd-composer-right"><button id="ag-pd-model-btn" data-ag-pd-model-trigger="true">Orchestrator</button></div></div></body></html>', {
    url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'innerWidth', 'innerHeight', 'localStorage'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.innerWidth = 1280; globalThis.innerHeight = 900; globalThis.localStorage = w.localStorage;
  try {
    let selectedModel = { label: 'Claude Opus 5.5 (Medium)', value: 201, modelId: 'claude-opus-5-5' };
    const modelOptions = [{ label: 'Gemini 4 Argon (Low)', value: 101, modelId: 'g4-argon' }, selectedModel, { label: 'Claude Opus 5.5 (High)', value: 202,
      modelId: 'claude-opus-5-5' }];
    w.__agyStudio = { getProjectModelSelector: () => ({ isReduxFallback: true, modelOptions, selectedModel, setSelectedModel: (o) => { selectedModel = o; } }) };
    const root = d.createElement('div'), right = d.querySelector('.ag-pd-composer-right'); right.prepend(root);
    realSyncModelPicker(root, right, { modelEffortPicker: true, showEffortBar: true, customizeModelList: true, hiddenModels: ['Gemini 4 Argon'],
      claudeTheme: 'matrix' }, { modelEffortPicker: 'Enhanced model capsule', effortLevel: 'Effort level' }, () => right);
    const btn = root.querySelector('button.dk-pill[data-el="modelPicker"]'), panel = root.querySelector('.dk-model-options');
    ok(btn && panel);
    const visibleModels = [...root.querySelectorAll('.dk-model-row')].map((r) => r.dataset.family); equal(visibleModels.includes('Gemini 4 Argon'), false);
    equal(visibleModels.includes('Claude Opus 5.5'), true);
    btn.getBoundingClientRect = () => ({ left: 500, right: 640, top: 240, bottom: 266, width: 140, height: 26 });
    const ev = new w.Event('beforetoggle'); ev.newState = 'open'; panel.dispatchEvent(ev); expectFields(panel.style, { top: '272px', bottom: 'auto' });
    root._modelPicker?.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('capsule picker soft-intercepts locked/busy model clicks without 3s error', async () => {
  const realSyncModelPicker = syncModelPicker;
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="zh-CN"><body><div id="ag-claude-projects-view" data-open="true"><div class="ag-pd-composer-right"><button id="ag-pd-model-btn" data-ag-pd-model-trigger="true" aria-disabled="true">Gemini 4 Carbon (High)</button></div></div></body></html>', {
    url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'innerWidth', 'innerHeight', 'localStorage'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.innerWidth = 1280; globalThis.innerHeight = 900; globalThis.localStorage = w.localStorage;
  try {
    let chooseCalls = 0;
    const modelA = { label: 'Gemini 4 Carbon (High)', value: 1, modelId: 'g4-carbon-high' };
    const modelB = { label: 'Gemini 4 Neon (High)', value: 2, modelId: 'g4-neon-high' };
    w.__agyStudio = { getProjectModelSelector: () => ({ modelOptions: [modelA, modelB], selectedModel: modelA,
      lockedReason: 'Model cannot be changed while the agent is running', setSelectedModel: () => { chooseCalls += 1; } }) };
    const root = d.createElement('div'), right = d.querySelector('.ag-pd-composer-right'); right.prepend(root);
    realSyncModelPicker(root, right, { modelEffortPicker: true, showEffortBar: false }, { modelEffortPicker: '优化模型胶囊' }, () => right);
    const panel = root.querySelector('.dk-model-options'), status = panel.querySelector('[role="status"]');
    const neonRow = [...panel.querySelectorAll('button.dk-model-row')].find((r) => r.dataset.label === modelB.label);
    ok(neonRow); neonRow.click(); await new Promise((r) => setTimeout(r, 10)); equal(chooseCalls, 0); equal(status.dataset.tone, 'muted');
    equal(status.textContent, '生成中，完成后可切换');
    const closeEv = new w.Event('beforetoggle'); closeEv.newState = 'closed'; panel.dispatchEvent(closeEv); equal(status.textContent, '');
    equal(status.dataset.tone, undefined); root._modelPicker?.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('Project Detail Redux-only model selector (no native trigger in DOM) preserves standalone Orchestrator dock instead of flat Orchestrator (Carbon/Neon) rows',
  async () => {
  const { createModelApi } = await import('../../desktop/core/model-api.mjs');
  const realSyncModelPicker = syncModelPicker;
  const dom = new JSDOM('<!doctype html><html><body><div id="ag-claude-projects-view" data-open="true"><div class="ag-pd-composer-right"><button id="ag-pd-model-btn" data-ag-pd-model-trigger="true">Gemini 4 Neon High</button></div></div></body></html>', {
    url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'innerWidth', 'innerHeight', 'localStorage'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.innerWidth = 1280; globalThis.innerHeight = 900; globalThis.localStorage = w.localStorage;
  try {
    const dispatched = [];
    const reduxStore = { getState: () => ({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 4 Neon (High)',
      modelId: 'gemini-4-neon-high', modelOrAlias: { choice: { value: 1532 } } }, { label: 'Gemini 4 Neon (Medium)', modelId: 'gemini-4-neon-medium',
      modelOrAlias: { choice: { value: 1533 } } }, { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', modelOrAlias: { choice: { value: 1427 } } },
      { label: 'Gemini 4 Carbon (Medium)', modelId: 'gemini-4-carbon-medium', modelOrAlias: { choice: { value: 1437 } } }, { label: 'Gemini 4 Hydrogen (High)',
      modelId: 'gemini-4-hydrogen-high', modelOrAlias: { choice: { value: 1525 } } }, { label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5-high',
      modelOrAlias: { choice: { value: 1402 } } }, { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', modelOrAlias: { choice: {
      value: 1537 } } }, { label: 'Orchestrator (Carbon)', modelId: 'gemini-pro-orchestrator', modelOrAlias: { choice: { value: 1667 } } }, {
      label: 'Orchestrator (Argon)', modelId: 'gemini-pro-orchestrator-argon', modelOrAlias: { choice: { value: 1681 } } }], clientModelSorts: [{
      name: 'Recommended', groups: [{ groupName: '', modelLabels: ['Gemini 4 Neon (High)', 'Gemini 4 Neon (Medium)', 'Gemini 4 Carbon (High)',
      'Gemini 4 Carbon (Medium)', 'Gemini 4 Hydrogen (High)', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Orchestrator (Argon)',
      'Claude Opus 5.5 (High)'] }] }], defaultOverrideModelConfig: { modelOrAlias: { choice: { value: 1532 } } } } }, modelSelection: { default: { model: 1532 },
      orchestratorByConversation: {} } }), dispatch: (act) => dispatched.push(act) };
    const modelApi = createModelApi({ L: (_zh, en) => en, later: (fn) => fn(), state: { disposed: false }, projects: { resolveProjectsStoreAndBindings: () => ({
      store: reduxStore }) } });
    const pdBtn = d.getElementById('ag-pd-model-btn'); equal(d.querySelector('button[data-testid="model-selector-trigger"]'), null);
    w.__agyStudio = { getProjectModelSelector: (btn) => modelApi.discoverModelSelectorApi(btn),
      getOrchestratorPrefModel: () => modelApi.getOrchestratorPrefModel() };
    const root = d.createElement('div'), right = d.querySelector('.ag-pd-composer-right'); right.prepend(root);
    realSyncModelPicker(root, right, { modelEffortPicker: true, showEffortBar: true }, { modelEffortPicker: 'Enhanced model capsule',
      effortLevel: 'Effort level' }, () => right);
    const panel = root.querySelector('.dk-model-options');
    const rowFamilies = [...panel.querySelectorAll('button.dk-model-row')].map((r) => r.dataset.family);
    const orchSlot = panel.querySelector('.dk-orch-slot'); equal(orchSlot.hidden, false);
    equal(rowFamilies.some((f) => /orchestrator/i.test(f)), false, `Orchestrator (Carbon/Neon/Argon) must not leak into flat model rows, got: ${JSON.stringify(
      rowFamilies)}`);
    deepEqual(rowFamilies, ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen (High)', 'Claude Opus 5.5 (High)']);
    root._modelPicker?.dispose(); modelApi.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('Remote/cloud native trigger (orchestratorPick undefined, static Orchestrator (Neon/Carbon/Argon) options) folds into standalone Orchestrator dock and switches cleanly',
  async () => {
  const realSyncModelPicker = syncModelPicker;
  const dom = new JSDOM('<!doctype html><html><body><div class="footer"><button data-testid="model-selector-trigger">Orchestrator (Neon)</button></div></body></html>', {
    url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const w = dom.window, d = w.document;
  const keys = ['window', 'document', 'innerWidth', 'innerHeight', 'localStorage', 'requestAnimationFrame'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.innerWidth = 1280; globalThis.innerHeight = 900; globalThis.localStorage = w.localStorage;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  try {
    const modelOptions = [{ label: 'Gemini 4 Neon (High)', value: 1532, modelId: 'gemini-4-neon-high' }, { label: 'Gemini 4 Neon (Medium)', value: 1533,
      modelId: 'gemini-4-neon-medium' }, { label: 'Gemini 4 Carbon (High)', value: 1427, modelId: 'gemini-4-carbon-high' }, { label: 'Gemini 4 Carbon (Medium)',
      value: 1437, modelId: 'gemini-4-carbon-medium' }, { label: 'Gemini 4 Hydrogen (High)', value: 1525, modelId: 'gemini-4-hydrogen-high' }, {
      label: 'Claude Opus 5.5 (High)', value: 1402, modelId: 'claude-opus-5-5-high' }, { label: 'Orchestrator (Neon)', value: 1537,
      modelId: 'gemini-pro-orchestrator-neon' }, { label: 'Orchestrator (Carbon)', value: 1667, modelId: 'gemini-pro-orchestrator' }, {
      label: 'Orchestrator (Argon)', value: 1681, modelId: 'gemini-pro-orchestrator-argon' }];
    let selectedModel = modelOptions[6];
    const selectedCalls = [];
    const selectorObj = { get selectedModel() { return selectedModel; }, modelOptions, groups: [{ options: modelOptions }], orchestratorPick: undefined,
      orchestratorPlanners: [], bestOfNConfig: { isBestOfNEnabled: false }, setSelectedModel(opt) { selectedCalls.push(opt.label); selectedModel = opt; } };
    const trig = d.querySelector('button[data-testid="model-selector-trigger"]');
    trig.__reactFiber$test = { memoizedProps: { placement: 'top-start', conversationId: undefined }, return: { memoizedProps: { value: selectorObj },
      return: null } };
    const footer = d.querySelector('.footer'), root = d.createElement('div'); footer.prepend(root);
    realSyncModelPicker(root, footer, { modelEffortPicker: true, showEffortBar: true }, { modelEffortPicker: 'Enhanced model capsule',
      effortLevel: 'Effort level' }, () => footer);
    const panel = root.querySelector('.dk-model-options');
    const rowFamilies = [...panel.querySelectorAll('button.dk-model-row')].map((r) => r.dataset.family);
    const orchSlot = panel.querySelector('.dk-orch-slot'), orchBtn = orchSlot.querySelector('button'); equal(orchSlot.hidden, false);
    equal(orchBtn.getAttribute('aria-checked'), 'true'); equal(panel.querySelector('.agy-effort'), null);
    equal(rowFamilies.some((f) => /orchestrator/i.test(f)), false, `Static Orchestrator (Neon/Carbon/Argon) must not appear as flat rows, got: ${JSON.stringify(
      rowFamilies)}`);
    const carbonRow = [...panel.querySelectorAll('button.dk-model-row')].find((r) => r.dataset.family === 'Gemini 4 Carbon');
    ok(carbonRow); carbonRow.click(); await new Promise((r) => setTimeout(r, 20)); equal(selectedCalls.at(-1), 'Orchestrator (Carbon)'); orchBtn.click();
    await new Promise((r) => setTimeout(r, 20)); equal(selectedCalls.at(-1), 'Gemini 4 Carbon (Medium)'); ok(panel.querySelector('.agy-effort')); orchBtn.click();
    await new Promise((r) => setTimeout(r, 20)); equal(selectedCalls.at(-1), 'Orchestrator (Carbon)'); root._modelPicker?.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('resume-banner suppresses pill during waiting states, clears stale cache, retries on settle, and preserves pendingForce', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-wait-guard', lang: 'en', width: 640 });
  const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
  await withGlobals(env, async () => {
    const mainBox = env.createEl('div'); mainBox.id = 'antigravity.agentSidePanelInputBox';
    const footer = env.createEl('div'); footer.className = 'agy-composer-footer';
    const leftGroup = env.createEl('div'); leftGroup.append(env.createEl('button'));
    const cancelBtn = env.createEl('button'); cancelBtn.setAttribute('data-testid', 'input-cancel-button'); cancelBtn.offsetParent = null;
    footer.append(leftGroup, cancelBtn); mainBox.append(footer);
    const convView = env.createEl('div'); convView.setAttribute('data-testid', 'conversation-view');
    const idleWaitNode = env.createEl('div'); idleWaitNode.setAttribute('data-testid', 'idle-status-text'); idleWaitNode.textContent = 'Waiting for subagent';
    idleWaitNode.offsetParent = null; convView.append(idleWaitNode);
    let storeState = { trajectorySummaries: { summaries: { 'conv-wait-guard': { status: 1, notFullyIdle: false, hasRunningSubagents: false,
      hasActiveChildren: false, backgroundTaskCount: 0, waitingSteps: [], interrupted: false, latestExecutorTerminationReason: 4, stepCount: 10 } } } };
    const storeListeners = new Set();
    const mockStore = { getState: () => storeState, subscribe: (fn) => { storeListeners.add(fn); return () => storeListeners.delete(fn); } };
    const rootEl = env.createEl('div'); rootEl.id = 'root';
    const rootChild = env.createEl('div'); rootChild['__reactFiber$mock'] = { memoizedProps: { store: mockStore }, return: null }; rootEl.append(rootChild);
    env.doc.body.append(rootEl, convView, mainBox);
    let rpcQueue = [{ ok: true, interrupted: true, reason: 'canceled', lastIdx: 10 }];
    let rpcCalls = [];
    env.win.__agProjectCall = (action, payload) => {
      rpcCalls.push({ action, payload });
      const next = rpcQueue.length > 1 ? rpcQueue.shift() : rpcQueue[0];
      return typeof next === 'function' ? next(payload) : Promise.resolve(next);
    };
    const rt = createResumeBannerRuntime({});
    let dirtyCalls = 0; rt.mount({ markDirty: () => { dirtyCalls += 1; rt.sync(); } }); rt.sync(); await tick(10);
    equal(env.doc.getElementById('agy-resume-pill'), null); equal(rt.getSignal('conv-wait-guard').available, true); idleWaitNode.offsetParent = {}; rt.sync();
    equal(rt.getSignal('conv-wait-guard').available, false); idleWaitNode.offsetParent = null;
    env.win.__ag_last_metrics = { cascadeId: 'conv-wait-guard', hasData: true, stats: { turns: 1, calls: 2, children: [{ id: 'sub1', running: true,
      killed: false }] } };
    rt.sync(); equal(rt.getSignal('conv-wait-guard').available, false); env.win.__ag_last_metrics = null;
    storeState = { trajectorySummaries: { summaries: { 'conv-wait-guard': { ...storeState.trajectorySummaries.summaries['conv-wait-guard'], notFullyIdle: true,
      backgroundTaskCount: 1 } } } };
    for (const fn of storeListeners) fn();
    ok(dirtyCalls >= 1); equal(rt.getSignal('conv-wait-guard').available, false);
    rpcQueue = [{ ok: true, interrupted: false, active: true, reason: 'running', lastIdx: 41 }, { ok: true, interrupted: true, reason: 'canceled', lastIdx: 42 }];
    const callsBeforeSettle = rpcCalls.length;
    storeState = { trajectorySummaries: { summaries: { 'conv-wait-guard': { ...storeState.trajectorySummaries.summaries['conv-wait-guard'], status: 1,
      notFullyIdle: false, backgroundTaskCount: 0, interrupted: true, latestExecutorTerminationReason: 2, stepCount: 43 } } } };
    for (const fn of storeListeners) fn();
    equal(rt.getSignal('conv-wait-guard').available, false); await tick(420); equal(rpcCalls.length, callsBeforeSettle + 1);
    equal(rt.getSignal('conv-wait-guard').available, false); await tick(820); equal(rpcCalls.length, callsBeforeSettle + 2);
    equal(rt.getSignal('conv-wait-guard').available, true); env.loc.pathname = '/c/conv-pending-force';
    let resolveFirst = null;
    let forceStep = 0;
    rpcQueue = [() => new Promise((resolve) => {
      forceStep += 1;
      if (forceStep === 1) resolveFirst = resolve; else resolve({ ok: true, interrupted: true, reason: 'error', lastIdx: 55 });
    })];
    rt.sync();
    storeState = { trajectorySummaries: { summaries: { 'conv-pending-force': { status: 1, notFullyIdle: false, hasRunningSubagents: false,
      hasActiveChildren: false, backgroundTaskCount: 0, waitingSteps: [], interrupted: true, latestExecutorTerminationReason: 1, stepCount: 56 } } } };
    for (const fn of storeListeners) fn();
    equal(forceStep, 1); resolveFirst({ ok: true, interrupted: false, reason: 'done', lastIdx: 54 }); await tick(30); equal(forceStep, 2);
    equal(rt.getSignal('conv-pending-force').available, true); rt.dispose(); equal(storeListeners.size, 0);
  });
});

test('resume-banner ignores stale A->B->A responses using reqGen token', async () => {
  const env = makeMockDomEnv({ pathname: '/c/conv-A', lang: 'en', width: 640 });
  const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
  await withGlobals(env, async () => {
    const mainBox = env.createEl('div'); mainBox.id = 'antigravity.agentSidePanelInputBox';
    const footer = env.createEl('div'); footer.className = 'agy-composer-footer';
    const leftGroup = env.createEl('div'); leftGroup.append(env.createEl('button')); footer.append(leftGroup); mainBox.append(footer);
    env.doc.body.append(mainBox);
    const pending = [];
    env.win.__agProjectCall = (_action, payload) => new Promise((resolve) => { pending.push({ cid: payload.cascadeId, resolve }); });
    const rt = createResumeBannerRuntime({}); rt.sync(); equal(pending.length, 1); equal(pending[0].cid, 'conv-A'); env.loc.pathname = '/c/conv-B'; rt.sync();
    equal(pending.length, 2); equal(pending[1].cid, 'conv-B'); env.loc.pathname = '/c/conv-A'; rt.sync(); equal(pending.length, 3);
    equal(pending[2].cid, 'conv-A'); pending[0].resolve({ ok: true, interrupted: true, reason: 'canceled', lastIdx: 1 }); await tick(10);
    equal(rt.getSignal('conv-A').available, false);
    let forcedCount = 0;
    env.win.__agProjectCall = (_action, payload) => {
      forcedCount += 1;
      return Promise.resolve({ ok: true, interrupted: true, reason: 'error', lastIdx: 99, cascadeId: payload.cascadeId });
    };
    env.win.__ag_last_metrics = { cascadeId: 'conv-A', hasData: true, stats: { turns: 2, calls: 3 } }; rt.sync(); equal(forcedCount, 0);
    pending[2].resolve({ ok: true, interrupted: false, reason: 'done', lastIdx: 98 }); await tick(20); equal(forcedCount, 1);
    equal(rt.getSignal('conv-A').available, true); rt.dispose();
  });
});

test('OWN_FOOTER_PILL_IDS stays aligned with host IDs and allows auto-compact + subagent pills to coexist', async () => {
  for (const id of OWN_FOOTER_PILL_IDS) { equal(OWN_HOST_IDS.has(id), true, `OWN_HOST_IDS must include ${id}`); }
  for (const id of OWN_ROW1_PILL_IDS) { equal(OWN_FOOTER_PILL_IDS.has(id), true, `OWN_FOOTER_PILL_IDS must include Row 1 pill ${id}`); }
  const env = makeMockDomEnv({ pathname: '/c/conv-coexist', lang: 'en', width: 640 });
  await withGlobals(env, () => {
    const mainBox = env.createEl('div'); mainBox.id = 'antigravity.agentSidePanelInputBox';
    const footer = env.createEl('div'); footer.className = 'agy-composer-footer';
    const leftGroup = env.createEl('div'); leftGroup.append(env.createEl('button'));
    const autonomyPill = env.createEl('div'); autonomyPill.id = 'agy-autonomy-pill'; leftGroup.append(autonomyPill); footer.append(leftGroup);
    mainBox.append(footer); env.doc.body.append(mainBox);
    env.win.__ag_last_metrics = { cascadeId: 'conv-coexist', stats: { children: [{ id: 'sub-1', agentName: 'Researcher', running: true, calls: 2,
      outTok: 120 }] } };
    const subRt = createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge });
    try {
      subRt.sync();
      const subPill = env.doc.getElementById('agy-main-subagent-pill'); ok(subPill); equal(subPill.getAttribute('data-agy-sub-state'), 'running');
      ok(env.doc.getElementById('agy-autonomy-pill'));
    } finally { subRt.dispose(); }
  });
});

test('studio/shared/prefs-schema.mjs is the single source of truth across build, daemon & runtime', async () => {
  const { DEFAULT_STUDIO_PREFS: schemaDefaults } = await import('../../studio/shared/prefs-schema.mjs');
  const { DEFAULT_STUDIO_PREFS: daemonDefaults } = await import('../../core/daemon/prefs-bundle.mjs'); strictEqual(daemonDefaults, schemaDefaults);
  equal('language' in schemaDefaults, false); equal('settingsLanguage' in schemaDefaults, false);
  const metaKeys = new Set(['schema', 'schemaVersion', 'updatedAt', 'uiPrefsUpdatedAt']), rt = createStudioPrefsRuntime({});
  try {
    const rtState = rt.get(); equal(rtState.schemaVersion, 3);
    const rtKeys = Object.keys(rtState).filter((k) => !metaKeys.has(k)).sort(); deepEqual(rtKeys, Object.keys(schemaDefaults).sort());
  } finally { rt.dispose(); }
  const bundle = await buildStudioBundle({ allowPrebuilt: false });
  deepEqual(Object.keys(bundle.prefs).filter((key) => !metaKeys.has(key)).sort(), Object.keys(schemaDefaults).sort());
  for (const key of Object.keys(schemaDefaults)) ok(bundle.jsBlock.includes(key), key);
});

test('Conversation-switch SWR isolation: core runtime metrics cache, subagent footer, footer running reset & autonomy signal controllers', async () => {
  const { createOpusGatePillRuntime } = await import('../../desktop/modules/opus-gate-pill.mjs');
  const { createAutoCompactRuntime } = await import('../../desktop/modules/auto-compact.mjs');
  const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms)), cid1 = '11111111-1111-4111-8111-111111111111';
  const cid2 = '22222222-2222-4222-8222-222222222222', runtimeSrc = readFileSync(join(REPO, 'core', 'runtime.js'), 'utf8');
  const rtDom = new JSDOM(`<!DOCTYPE html><html><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer"><div><button type="button">+</button></div><div><button type="button">Send</button></div></div>
      </div>
    </body></html>`, {
    url: `https://127.0.0.1/c/${cid1}`, runScripts: 'outside-only', pretendToBeVisual: true });
  try {
    const rw = rtDom.window, requestedCids = []; rw.__agRequestMetrics = (c) => requestedCids.push(c);
    const bootPayload = { version: 'anti-claude-test', platform: 'darwin', enabled: true, modules: { i18n: false, metrics: true, zoomShortcuts: false,
      customCss: false, customJs: true }, themeVars: {}, darkThemeVars: {}, cssText: '', customCss: '', dict: {} };
    rw.eval(desktopScript(runtimeSrc, bootPayload));
    const m1 = { cascadeId: cid1, hasData: true, inlineHtml: '<span>120 tok/s</span>', tooltipHtml: '<div>A</div>', metrics: { displayTps: 120 } };
    const m2 = { cascadeId: cid2, hasData: true, inlineHtml: '<span>45 tok/s</span>', tooltipHtml: '<div>B</div>', metrics: { displayTps: 45 } };
    rw.__agyStudio.renderMetrics(m1); rw.history.pushState({}, '', `/c/${cid2}`); rw.__agyStudio.checkRoute(); rw.__agyStudio.renderMetrics(m2);
    equal(rw.__ag_last_metrics.cascadeId, cid2); rw.__agyStudio.renderMetrics({ ...m1, tooltipHtml: '<div>A-late</div>' });
    equal(rw.__ag_last_metrics.cascadeId, cid2); rw.history.pushState({}, '', `/c/${cid1}`); rw.__agyStudio.checkRoute();
    equal(rw.__ag_last_metrics.cascadeId, cid1); equal(rw.document.getElementById('ag-live-metrics-pill').style.display, 'inline-flex');
    equal(requestedCids.at(-1), cid1);
    // Navigating from /c/<cid1> to brand-new chat / must clear metrics, unwatch daemon, hide pill & ignore late pushes
    rw.history.pushState({}, '', '/'); rw.__agyStudio.checkRoute();
    equal(rw.__ag_last_metrics, null); equal(rw.__ag_watched_cascade_id, ''); equal(requestedCids.at(-1), '');
    const homePill = rw.document.getElementById('ag-live-metrics-pill');
    equal(homePill.style.display, 'none'); equal(homePill.querySelector('[data-agy-speed-num="1"]')?.textContent || '', '');
    rw.__agyStudio.renderMetrics({ ...m1, tooltipHtml: '<div>A-late-on-home</div>' });
    equal(rw.__ag_last_metrics, null); equal(homePill.style.display, 'none');
    equal(homePill.querySelector('[data-agy-speed-num="1"]')?.textContent || '', '');
    // Navigating to an uncached /c/<cid3> must also clear stale metrics instead of leaking cid1
    const cid3 = '33333333-3333-4333-8333-333333333333';
    rw.history.pushState({}, '', `/c/${cid1}`); rw.__agyStudio.checkRoute();
    equal(rw.__ag_last_metrics.cascadeId, cid1); equal(homePill.style.display, 'inline-flex');
    rw.history.pushState({}, '', `/c/${cid3}`); rw.__agyStudio.checkRoute();
    equal(rw.__ag_last_metrics, null); equal(homePill.style.display, 'none');
    equal(homePill.querySelector('[data-agy-speed-num="1"]')?.textContent || '', '');
    equal(requestedCids.at(-1), cid3);
  } finally { rtDom.window.close(); }
  const subEnv = makeMockDomEnv({ pathname: '/c/main-chat', lang: 'en', width: 640 }); subEnv.loc.search = '?tab=subagent_convo__sub-A';
  await withGlobals(subEnv, async () => {
    const comp = subEnv.createEl('div'); comp.setAttribute('data-testid', 'subagent-tab-composer');
    const footer = subEnv.createEl('div'); footer.className = 'agy-composer-footer';
    const leftGroup = subEnv.createEl('div'); leftGroup.append(subEnv.createEl('button')); footer.append(leftGroup); comp.append(footer);
    subEnv.doc.body.append(comp);
    let resolveSubB = null;
    subEnv.win.__agProjectCall = (_action, payload) => {
      if (payload.cascadeId === 'sub-A') {
        return Promise.resolve({ ok: true, hasData: true, modelName: 'Gemini 4 Flash', running: true, pct: 22, contextTokens: 22000, maxContextTokens: 100000,
          tps: 180, ttft: 1.2 });
      }
      return new Promise((resolve) => { resolveSubB = resolve; });
    };
    const subRt = createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge }); subRt.sync(); await tick(15);
    equal(leftGroup.querySelector('[data-agy-sub-pill="model"]')?.hidden, false); subEnv.loc.search = '?tab=subagent_convo__sub-B'; subRt.sync();
    equal(leftGroup.querySelector('[data-agy-sub-pill="model"]')?.hidden, true); equal(leftGroup.querySelector('[data-agy-sub-pill="ctx"]')?.hidden, true);
    resolveSubB?.({ ok: true, hasData: true, modelName: 'Claude Opus 5.5', running: false, pct: 40, contextTokens: 40000, maxContextTokens: 100000, tps: 60,
      ttft: 1.5 });
    await tick(15); equal(leftGroup.querySelector('[data-agy-sub-pill="model"]')?.hidden, false); subRt.dispose();
  });
  const footEnv = makeMockDomEnv({ pathname: '/c/chat-run', lang: 'en', width: 640 });
  await withGlobals(footEnv, () => {
    const mainBox = footEnv.createEl('div'); mainBox.id = 'antigravity.agentSidePanelInputBox';
    const footer = footEnv.createEl('div'); footer.className = 'agy-composer-footer';
    const leftGroup = footEnv.createEl('div'), btn = footEnv.createEl('button'), cancelBtn = footEnv.createEl('button');
    cancelBtn.setAttribute('data-testid', 'input-cancel-button'); cancelBtn.offsetParent = {}; leftGroup.append(btn); footer.append(leftGroup, cancelBtn);
    const pill = footEnv.createEl('div'); pill.id = 'ag-live-metrics-pill';
    const textEl = footEnv.createEl('span'); textEl.id = 'ag-live-metrics-text'; pill.append(textEl); leftGroup.append(pill); mainBox.append(footer);
    footEnv.doc.body.append(mainBox);
    const footRt = createFooterUnifiedRuntime(); footRt.sync(); equal(pill.getAttribute('data-agy-motion'), 'active'); cancelBtn.remove();
    footEnv.loc.pathname = '/c/chat-idle'; footRt.sync(); equal(pill.getAttribute('data-agy-motion'), 'idle'); footRt.dispose();
  });
  const swrEnv = makeMockDomEnv({ pathname: '/c/swr-A', lang: 'en', width: 640 });
  await withGlobals(swrEnv, async () => {
    let delayA = false;
    let resolveDelayedA = [];
    swrEnv.win.__agProjectCall = (action, payload) => {
      if (payload?.cascadeId === 'swr-A' && delayA) { return new Promise((resolve) => resolveDelayedA.push(resolve)); }
      if (action === 'conversation.resumeState.get') {
        return Promise.resolve(payload.cascadeId === 'swr-A' ? { ok: true, interrupted: true, reason: 'canceled', lastIdx: 4 } : { ok: true, interrupted: false });
      }
      if (action === 'opus.status.get') {
        return Promise.resolve(payload.cascadeId === 'swr-A'
          ? { ok: true, proposal: null, quotaState: { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 60 } } }
          : { ok: true, proposal: null, quotaState: { claude: { fiveHourRemainingPct: 50, weeklyRemainingPct: 40 } } });
      }
      if (action === 'compact.status.get') {
        return Promise.resolve(payload.cascadeId === 'swr-A' ? { ok: true, request: { id: 'ac-1', ctxPct: 86, kind: 'threshold' } } : { ok: true, request: null });
      }
      return Promise.resolve({ ok: false });
    };
    const prefsStub = { get: () => ({ resumeBannerEnabled: true, opusGateMode: 'on', autoCompactMode: 'semi' }) };
    const resRt = createResumeBannerRuntime({ studioPrefs: prefsStub }), revRt = createOpusGatePillRuntime({ studioPrefs: prefsStub });
    const acRt = createAutoCompactRuntime({ studioPrefs: prefsStub }); resRt.sync(); revRt.sync(); acRt.sync(); await tick(20);
    equal(resRt.getSignal('swr-A').available, true); equal(revRt.getSignal('swr-A').proposal, null);
    equal(revRt.getSignal('swr-A').quotaState?.claude?.fiveHourRemainingPct, 80); equal(acRt.getSignal('swr-A').available, true);
    swrEnv.loc.pathname = '/c/swr-B'; resRt.sync(); revRt.sync(); acRt.sync(); await tick(20); equal(resRt.getSignal('swr-B').available, false);
    equal(revRt.getSignal('swr-B').quotaState?.claude?.fiveHourRemainingPct, 50); delayA = true;
    swrEnv.loc.pathname = '/c/swr-A'; resRt.sync(); revRt.sync(); acRt.sync(); equal(resRt.getSignal('swr-A').available, true);
    equal(revRt.getSignal('swr-A').proposal, null); equal(revRt.getSignal('swr-A').quotaState?.claude?.fiveHourRemainingPct, 80);
    equal(acRt.getSignal('swr-A').available, true); resolveDelayedA.forEach((r) => r({ ok: false }));
    resRt.dispose(); revRt.dispose(); acRt.dispose();
  });
});

test('Orchestrator/Neon alignment: partial executor roles preserve Neon planners, Mendel refreshes open Settings, mid-chat toast fires once, and remote rejects mismatched planner', async () => {
  const { createModelApi } = await import('../../desktop/core/model-api.mjs');
  const { createStudioSettingsRuntime } = await import('../../desktop/modules/studio-settings.mjs');
  const { createTapModelController } = await import('../../desktop/modules/remote-tap-models.mjs');

  // 1. Overlapping gemini-4-neon in partial executor roles + open Settings refresh on Mendel load
  {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><button data-testid="model-selector-trigger">Gemini 4 Neon (High)</button></body></html>', {
      url: 'http://127.0.0.1/c/conv-overlap',
    });
    const w = dom.window, d = w.document;
    const keys = ['window', 'document', 'location', 'localStorage'];
    const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    globalThis.window = w; globalThis.document = d; globalThis.location = w.location; globalThis.localStorage = w.localStorage;
    try {
      const modelOptions = [
        { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 1535 },
        { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', value: 1532 },
        { label: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-high', value: 1603 },
        { label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5-high', value: 1402 },
        { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', value: 1537 },
      ];
      const reduxStore = {
        getState: () => ({
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: modelOptions.map((o) => ({ label: o.label, modelId: o.modelId, modelOrAlias: { choice: { value: o.value } } })),
            },
          },
          modelSelection: { default: { model: 1532 }, orchestratorByConversation: {} },
        }),
        dispatch() {},
      };
      w.__ag_test_executor_roles = ['gemini-4-neon', 'gemini-4-hydrogen'];
      const modelApiPartial = createModelApi({
        L: (_zh, en) => en, later: (fn) => fn(), state: { disposed: false },
        projects: { resolveProjectsStoreAndBindings: () => ({ store: reduxStore }) },
      });
      const rxApi = modelApiPartial.buildReduxModelSelectorApi();
      deepEqual(
        (rxApi?.orchestratorPlanners || []).map((p) => p.label),
        ['Gemini 4 Neon (XHigh)', 'Gemini 4 Neon (High)', 'Claude Opus 5.5 (High)']
      );
      modelApiPartial.dispose();
      delete w.__ag_test_executor_roles;

      // Async Mendel role arrival refreshes an already-open Settings Models view
      const trig = d.querySelector('button[data-testid="model-selector-trigger"]');
      trig.__reactFiber$t = { memoizedProps: { setSelectedModel() {}, modelOptions, orchestratorPlanners: [modelOptions[0], modelOptions[1]] }, return: null };
      let resolveMendel;
      d.getElementById('root').__reactContainer$m = {
        memoizedProps: { value: { getMendelFlags: () => new Promise((r) => { resolveMendel = r; }) } },
        child: null, sibling: null,
      };
      w.__ag_test_pref_store = { getState: () => ({ getPrefValue: () => 0, setPrefValue: async () => true }) };
      const rt = { L: (_zh, en) => en, later: (fn) => fn(), state: { disposed: false }, settings: null };
      const modelApi = createModelApi(rt);
      const studioPrefs = createStudioPrefsRuntime({ desktop: { getExecutorBaseIds: modelApi.getExecutorBaseIds } });
      const settings = rt.settings = createStudioSettingsRuntime({ studioPrefs });
      settings.openDrawer('models');
      const optsBefore = [...d.querySelectorAll('select[data-ms-host="orchestratorExecutorModel"] option')].map((o) => o.textContent);
      equal(optsBefore.includes('Gemini 4 Neon (XHigh)'), false);
      resolveMendel({
        experimentConfig: {
          experiments: [{ keyString: 'orchestrator-model-roles', payload: { value: JSON.stringify({ orchestrators: ['gemini-4-neon'], executors: ['gemini-4-neon', 'gemini-4-hydrogen'] }) } }],
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      const optsAfter = [...d.querySelectorAll('select[data-ms-host="orchestratorExecutorModel"] option')].map((o) => o.textContent);
      equal(optsAfter.includes('Gemini 4 Neon (XHigh)'), true);
      settings.dispose(); studioPrefs.dispose(); modelApi.dispose();
    } finally {
      for (const k of keys) {
        const desc = prev.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
      }
      w.close();
    }
  }

  // 2. Mid-conversation non-Orch -> Orch toast gating & one-shot action
  {
    const env = makeMockDomEnv({ pathname: '/c/conv-started', lang: 'en', width: 720 });
    await withGlobals(env, () => {
      const summaries = { 'conv-started': { stepCount: 3 }, 'conv-empty': { stepCount: 0 }, 'conv-orch': { stepCount: 5 } };
      const rootDiv = env.createEl('div'); rootDiv.id = 'root';
      const rootChild = env.createEl('div');
      rootChild.__reactFiber$store = { memoizedProps: { store: { getState: () => ({ trajectorySummaries: { summaries } }) } }, return: null };
      rootDiv.append(rootChild);
      const convView = env.createEl('div'); convView.setAttribute('data-testid', 'conversation-view');
      const footer = env.createEl('div'); footer.className = 'agy-composer-footer';
      const leftGroup = env.createEl('div'), triggerWrap = env.createEl('div'), trigger = env.createEl('button');
      trigger.setAttribute('data-testid', 'model-selector-trigger'); trigger.textContent = 'Gemini 4 Neon High';
      triggerWrap.append(trigger); leftGroup.append(triggerWrap); footer.append(leftGroup); convView.append(footer);
      env.doc.body.append(rootDiv, convView);
      leftGroup.checkVisibility = () => true; footer.checkVisibility = () => true;
      const origCreate = env.doc.createElement;
      env.doc.createElement = (tag) => {
        const el = origCreate(tag);
        el.attachShadow = () => {
          const sr = origCreate('shadow-root'); sr.getElementById = (id) => sr.querySelector(`#${id}`); el.shadowRoot = sr; return sr;
        };
        return el;
      };
      const notices = [], startedProjects = [];
      const projectsStub = {
        showProjectsFloatingNotice: (msg, opts) => notices.push({ msg, opts }),
        resolveActiveConversationContext: (cid) => ({ cid, projectId: 'proj-42' }),
        startNewChatInProjectById: (pid) => startedProjects.push(pid),
      };
      const picker = createCapsulePickerRuntime({
        prefs: { modelEffortPicker: true }, projects: projectsStub,
        labelsByLang: { en: { modelEffortPicker: 'Enhanced model capsule' }, 'zh-CN': { modelEffortPicker: '优化模型胶囊' } },
        shadowCss: '',
        syncModelPicker: (root) => {
          let btn = root.querySelector('button.dk-pill[data-el="modelPicker"]');
          if (!btn) {
            btn = origCreate('button'); btn.className = 'dk-pill'; btn.setAttribute('data-el', 'modelPicker');
            const tw = origCreate('span'); tw.className = 'dk-mp-text';
            const nm = origCreate('span'); nm.className = 'dk-mp-name'; tw.append(nm); btn.append(tw); root.append(btn);
          }
          btn.querySelector('.dk-mp-name').textContent = trigger.textContent;
        },
        effortEffects: () => ({ applySidecarPrefs() {} }), motionThemes, shortenModelName, shortenEffortBadge,
      });

      // Started conversation: non-Orch -> Orch fires ONCE, action launches new chat in project
      picker.sync(() => {}); equal(notices.length, 0);
      trigger.textContent = 'Orchestrator'; picker.sync(() => {}); equal(notices.length, 1);
      equal(notices[0].msg, 'Start a new conversation to activate Orchestrator');
      equal(notices[0].opts.actionLabel, 'New chat');
      notices[0].opts.onAction(); deepEqual(startedProjects, ['proj-42']);
      // Repeated toggle in same conversation does NOT spam
      trigger.textContent = 'Gemini 4 Neon High'; picker.sync(() => {});
      trigger.textContent = 'Orchestrator'; picker.sync(() => {}); equal(notices.length, 1);
      // Navigating directly into an existing Orchestrator chat NEVER triggers a toast
      env.loc.pathname = '/c/conv-orch'; trigger.textContent = 'Orchestrator'; picker.sync(() => {}); equal(notices.length, 1);
      // Empty draft conversation (stepCount === 0) stays quiet
      env.loc.pathname = '/c/conv-empty'; trigger.textContent = 'Gemini 4 Neon High'; picker.sync(() => {});
      trigger.textContent = 'Orchestrator'; picker.sync(() => {}); equal(notices.length, 1);
      // Home route '/' stays quiet
      env.loc.pathname = '/'; trigger.textContent = 'Gemini 4 Neon High'; picker.sync(() => {});
      trigger.textContent = 'Orchestrator'; picker.sync(() => {}); equal(notices.length, 1);
      picker.dispose();
    });
  }

  // 3. Remote selectModel rejects plannerModel paired with non-Orchestrator target
  {
    const dispatched = [];
    const modelOptions = [
      { label: 'Gemini 4 Neon (High)', value: 1532, modelId: 'gemini-4-neon-high' },
      { label: 'Claude Opus 5.5 (High)', value: 1402, modelId: 'claude-opus-5-5-high' },
      { label: 'Orchestrator (Neon)', value: 1537, modelId: 'gemini-pro-orchestrator-neon' },
    ];
    const mockStore = {
      getState: () => ({
        userStatus: { cascadeModelConfigData: { clientModelConfigs: modelOptions } },
        modelSelection: { default: { model: 1532 }, orchestratorByConversation: {} },
      }),
      dispatch: (a) => dispatched.push(a),
    };
    const ctrl = createTapModelController({
      modelApi: {
        isOrchestratorModelOpt: (o) => o?.modelId?.startsWith('gemini-pro-orchestrator'),
        discoverModelSelectorApi: () => ({ modelOptions, orchestratorPlanners: [modelOptions[0], modelOptions[1]] }),
      },
      locateHandles: () => ({ store: mockStore }),
      safeCall: (fn) => { try { return fn(); } catch { return undefined; } },
      discoverSlashCommandItems: () => [],
      uuidRe: /^[0-9a-f-]{36}$/i,
    });
    const rejected = ctrl.selectModel({ model: 1532, plannerModel: 1402 });
    deepEqual(rejected, { ok: false, error: 'incompatible_planner_model' });
    equal(dispatched.length, 0);
    const accepted = ctrl.selectModel({ model: 1537, plannerModel: 1532 });
    equal(accepted.ok, true);
    equal(dispatched.some((a) => a.type === 'modelSelection/orchestratorModelPicked' && a.payload.model === 1532), true);
    equal(dispatched.some((a) => a.type === 'modelSelection/modelPicked' && a.payload.model === 1537), true);
  }
});
