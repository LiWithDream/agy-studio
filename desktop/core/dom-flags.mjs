/**
 * Centralized O(1) DOM state attribute marker (eliminates global CSS `:has()` selectors).
 * Runs inside MagaKernel Read -> Write phases so Blink style invalidation remains O(1) per node.
 */
import { hasDocument, isCallable, trimText } from './env.mjs';
import {
  setAttr, dropAttr, elementById, findAll, findOne, nearest, readAttr, ATTR_AG_HAS_DETAIL, ATTR_AG_UX_TT,
  ATTR_ARIA_EXPANDED, ATTR_COLLAPSED, ATTR_MAGA_EDITOR_WRAP, ATTR_MAGA_FOOTER_SHELL, ATTR_MAGA_HAS_BROWSER_HOLE,
  ATTR_MAGA_HAS_TOOLS, ATTR_MAGA_NATIVE_ELAPSED, ATTR_MAGA_PIN_GLYPH, ATTR_MAGA_Q_ICON, ATTR_TESTID, SEL_AGENT_INPUT_BOX,
  SEL_AGY_COMPOSER_FOOTER, SEL_AUX_PANE_SPLIT, SEL_BUTTON_OVERVIEW_PANEL_ROW_REVIEW,
  SEL_MAIN_CONTENT_BODY_SIDE_PANEL_BODY, SEL_OVERVIEW_PANEL, SEL_SETTINGS_SIDEBAR, SEL_STEP_ROWS_TRUE,
  SEL_SUBAGENT_TAB_CONVERSATION, SEL_TOOL_GROUP_ELAPSED, UI_AG_CLAUDE_RECENT_SECTION, UI_AG_LIVE_METRICS_TOOLTIP,
} from './dom.mjs';

const MANAGED_MAGA_ATTRS = [
  ATTR_MAGA_FOOTER_SHELL, ATTR_MAGA_EDITOR_WRAP, ATTR_MAGA_HAS_TOOLS, ATTR_MAGA_Q_ICON, ATTR_MAGA_NATIVE_ELAPSED, ATTR_MAGA_HAS_BROWSER_HOLE, 'data-maga-sub-sidebar-wrap', 'data-maga-sub-conv-wrap',
  'data-maga-sub-conv-outer', 'data-maga-settings-host', 'data-maga-settings-wrap', 'data-maga-card-split',
  ATTR_MAGA_PIN_GLYPH,
];

function syncAttrSet(attr, desiredSet) {
  if (!hasDocument() || !desiredSet) return;
  const existing = document.querySelectorAll?.(`[${attr}]`) || [];
  for (let i = 0; i < existing.length; i += 1) { const el = existing[i]; if (!desiredSet.has(el)) dropAttr(el, attr); }
  for (const el of desiredSet) { if (el) setAttr(el, attr, '1'); }
}

function safeQsa(root, selector) {
  try { return isCallable(root?.querySelectorAll) ? findAll(root, selector) : []; } catch { return []; }
}

export function createDomFlagsFeature() {
  let disposed = false;

  function readComposerAndMetrics(snapshot) {
    const footerShells = new Set();
    const footers = snapshot?.footers || Array.from(safeQsa(document, SEL_AGY_COMPOSER_FOOTER));
    for (let i = 0; i < footers.length; i += 1) {
      const f = footers[i];
      if (!f || nearest(f, '[data-testid="voice-dock-composer"], [data-testid="side-question-tab-content"]')) continue;
      if (nearest(f, SEL_AGENT_INPUT_BOX) && f.parentElement?.tagName === 'DIV') { footerShells.add(f.parentElement); }
    }
    const editorWraps = new Set();
    const eds = safeQsa(document, '#antigravity\\.agentSidePanelInputBox [data-lexical-editor="true"]');
    for (let i = 0; i < eds.length; i += 1) {
      const p = eds[i]?.parentElement;
      if (p && p.tagName === 'DIV') editorWraps.add(p);
    }
    const ttEl = hasDocument() ? elementById(UI_AG_LIVE_METRICS_TOOLTIP) : null;
    const hasUxTt = Boolean(ttEl && Array.from(ttEl.children || []).some((ch) => ch.classList?.contains?.('ag-ux-tt')));
    return { footerShells, editorWraps, ttEl, hasUxTt };
  }

  function readStreamFlags() {
    const hasToolsRows = new Set(), stepRows = safeQsa(document, SEL_STEP_ROWS_TRUE);
    for (let i = 0; i < stepRows.length; i += 1) {
      const row = stepRows[i];
      if (
        findOne(row,
          '[data-testid="tool-group-collapsible"], :scope > [data-step-index] > div > div > div[role="button"][aria-expanded], [data-maga-step-trigger="1"]'
        )
      ) { hasToolsRows.add(row); }
    }
    const qIcons = new Set();
    const qPaths = safeQsa(document, '.rounded-xl.border > div.border-b > svg > path[d^="M477.92-295.77"]');
    for (let i = 0; i < qPaths.length; i += 1) { const svg = qPaths[i]?.parentElement; if (svg) qIcons.add(svg); }
    const nativeElapsed = new Set();
    const toolRows = safeQsa(document, '[data-testid="tool-group-collapsible"]');
    for (let i = 0; i < toolRows.length; i += 1) {
      const row = toolRows[i];
      if (findOne(row, SEL_TOOL_GROUP_ELAPSED)) { nativeElapsed.add(row); }
    }
    const browserHoles = new Set();
    const holeEls = safeQsa(document, '[data-browser-hole="true"]');
    for (let i = 0; i < holeEls.length; i += 1) {
      const container = nearest(holeEls[i], SEL_MAIN_CONTENT_BODY_SIDE_PANEL_BODY);
      if (container) browserHoles.add(container);
    }
    return { hasToolsRows, qIcons, nativeElapsed, browserHoles };
  }

  function readSubagentFlags(snapshot) {
    const subSidebarWraps = new Set(), subConvWraps = new Set(), subConvOuters = new Set();
    const split = snapshot?.auxSplit || findOne(document, SEL_AUX_PANE_SPLIT);
    const splitChildren = split?.children ? Array.from(split.children) : [];
    const pane = splitChildren.length > 0 ? splitChildren[splitChildren.length - 1] : null;
    if (pane) {
      const sidebars = safeQsa(pane, '[data-testid="subagent-tab-sidebar"]');
      for (let i = 0; i < sidebars.length; i += 1) {
        let el = sidebars[i]?.parentElement;
        while (el && el !== pane) {
          if (el.tagName === 'DIV' && !findOne(el, SEL_SUBAGENT_TAB_CONVERSATION)) { subSidebarWraps.add(el); }
          el = el.parentElement;
        }
      }
      const convs = safeQsa(pane, SEL_SUBAGENT_TAB_CONVERSATION);
      for (let i = 0; i < convs.length; i += 1) {
        const p1 = convs[i]?.parentElement;
        if (p1 && p1 !== pane && p1.tagName === 'DIV') {
          subConvWraps.add(p1);
          const p2 = p1.parentElement;
          if (p2 && p2 !== pane && p2.tagName === 'DIV') { subConvOuters.add(p2); }
        }
      }
    }
    return { subSidebarWraps, subConvWraps, subConvOuters };
  }

  function readSettingsFlags(snapshot) {
    const settingsHosts = new Set(), settingsWraps = new Set();
    const sb = snapshot?.settingsSidebar || findOne(document, SEL_SETTINGS_SIDEBAR);
    if (sb) {
      const dialog = nearest(sb, '[role="dialog"]');
      if (dialog) settingsHosts.add(dialog);
      const splitRoot = nearest(sb, '[data-split-root]');
      if (splitRoot) settingsHosts.add(splitRoot);
      const p1 = sb.parentElement;
      if (p1 && p1.tagName === 'DIV') {
        settingsWraps.add(p1);
        const p2 = p1.parentElement;
        if (p2 && p2.tagName === 'DIV') settingsWraps.add(p2);
      }
    }
    const cardSplits = new Set();
    const splitHeaders = safeQsa(document, '.agy-card > div > div.w-full.flex.justify-between');
    for (let i = 0; i < splitHeaders.length; i += 1) {
      const cardChild = splitHeaders[i]?.parentElement;
      if (cardChild) cardSplits.add(cardChild);
    }
    return { settingsHosts, settingsWraps, cardSplits };
  }

  function readSidebarFlags() {
    const pinGlyphs = new Set();
    const glyphs = safeQsa(document, '[data-testid="conversation-row-sidebar"][data-pinned="true"] span > svg[data-project-glyph]');
    for (let i = 0; i < glyphs.length; i += 1) { const span = glyphs[i]?.parentElement; if (span) pinGlyphs.add(span); }
    const recentSec = hasDocument() ? elementById(UI_AG_CLAUDE_RECENT_SECTION) : null;
    const recentCollapsed = Boolean(
      recentSec &&
        Array.from(recentSec.children || []).some((ch) => {
          if (ch.classList?.contains?.('ag-recent-hdr') && readAttr(ch, ATTR_ARIA_EXPANDED) === 'false') return true;
          if (ch.classList?.contains?.('ag-recent-hdr-bar')) {
            return Array.from(ch.children || []).some(
              (sub) => sub.classList?.contains?.('ag-recent-hdr') && readAttr(sub, ATTR_ARIA_EXPANDED) === 'false'
            );
          }
          return false;
        })
    );
    return { pinGlyphs, recentSec, recentCollapsed };
  }

  function readOverviewFlags(snapshot) {
    const reviewDetailBtns = new Set();
    const ovPanel = snapshot?.ovPanel || findOne(document, SEL_OVERVIEW_PANEL);
    if (ovPanel) {
      const btns = safeQsa(ovPanel, SEL_BUTTON_OVERVIEW_PANEL_ROW_REVIEW);
      for (let i = 0; i < btns.length; i += 1) {
        const btn = btns[i], children = Array.from(btn?.children || []);
        const detail = children.find((c) => readAttr(c, ATTR_TESTID) === 'overview-panel-row-review-detail');
        if (detail && trimText(detail.textContent)) { reviewDetailBtns.add(btn); }
      }
    }
    return { reviewDetailBtns };
  }

  function read(snapshot = null) {
    if (disposed || !hasDocument()) return null;
    const topics = snapshot?.topics;
    const runAll = !topics || topics.has('all') || topics.has('route');
    const plan = {};
    if (runAll || topics.has('composer') || topics.has('metrics')) { plan.composer = readComposerAndMetrics(snapshot); }
    if (runAll || topics.has('stream')) { plan.stream = readStreamFlags(); }
    if (runAll || topics.has('subagent') || topics.has('composer')) { plan.subagent = readSubagentFlags(snapshot); }
    if (runAll || topics.has('settings') || topics.has('overview')) { plan.settings = readSettingsFlags(snapshot); }
    if (runAll || topics.has('sidebar')) { plan.sidebar = readSidebarFlags(); }
    if (runAll || topics.has('overview')) { plan.overview = readOverviewFlags(snapshot); }
    return plan;
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed || !hasDocument()) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    if (plan.composer) {
      syncAttrSet(ATTR_MAGA_FOOTER_SHELL, plan.composer.footerShells);
      syncAttrSet(ATTR_MAGA_EDITOR_WRAP, plan.composer.editorWraps);
      if (plan.composer.ttEl) { setAttr(plan.composer.ttEl, ATTR_AG_UX_TT, plan.composer.hasUxTt ? '1' : null); }
    }
    if (plan.stream) {
      syncAttrSet(ATTR_MAGA_HAS_TOOLS, plan.stream.hasToolsRows);
      syncAttrSet(ATTR_MAGA_Q_ICON, plan.stream.qIcons);
      syncAttrSet(ATTR_MAGA_NATIVE_ELAPSED, plan.stream.nativeElapsed);
      syncAttrSet(ATTR_MAGA_HAS_BROWSER_HOLE, plan.stream.browserHoles);
    }
    if (plan.subagent) {
      syncAttrSet('data-maga-sub-sidebar-wrap', plan.subagent.subSidebarWraps);
      syncAttrSet('data-maga-sub-conv-wrap', plan.subagent.subConvWraps);
      syncAttrSet('data-maga-sub-conv-outer', plan.subagent.subConvOuters);
    }
    if (plan.settings) {
      syncAttrSet('data-maga-settings-host', plan.settings.settingsHosts);
      syncAttrSet('data-maga-settings-wrap', plan.settings.settingsWraps);
      syncAttrSet('data-maga-card-split', plan.settings.cardSplits);
    }
    if (plan.sidebar) {
      syncAttrSet(ATTR_MAGA_PIN_GLYPH, plan.sidebar.pinGlyphs);
      if (plan.sidebar.recentSec) { setAttr(plan.sidebar.recentSec, ATTR_COLLAPSED, plan.sidebar.recentCollapsed ? '1' : null); }
    }
    if (plan.overview) { syncAttrSet(ATTR_AG_HAS_DETAIL, plan.overview.reviewDetailBtns); }
  }

  function sync() { if (disposed) return; write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (!hasDocument()) return;
    for (let i = 0; i < MANAGED_MAGA_ATTRS.length; i += 1) {
      const attr = MANAGED_MAGA_ATTRS[i], els = safeQsa(document, `[${attr}]`);
      for (let j = 0; j < els.length; j += 1) { dropAttr(els[j], attr); }
    }
  }

  return {
    topics: ['composer', 'stream', 'sidebar', 'overview', 'subagent', 'settings', 'metrics', 'route'],
    read, write, sync, dispose,
  };
}
