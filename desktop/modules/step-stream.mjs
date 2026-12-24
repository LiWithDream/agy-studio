/**
 * Conversation step stream unfold, 190ms collapse ghost, live orbiting running timer,
 * CJK inline-pill boundary hygiene, long code block folding & sticky headers, and custom DOM flags.
 */
import {
  ATTR_MAGA_RUNNING, appendNode, bindEvent, dropAttr, findAll, findOne, hasAttr, nearest, newElement, pageElements,
  reactFiberKey, readAttr, rectOf, unbindEvent, writeAttr, ATTR_AGY_MOTION, ATTR_AGY_SUB_ACTIVE, ATTR_AG_INLINE_STREAM,
  ATTR_ARIA_EXPANDED, ATTR_ARIA_HIDDEN, ATTR_MAGA_EDITOR_WRAP, ATTR_MAGA_HAS_BROWSER_HOLE, ATTR_MAGA_HAS_TOOLS,
  ATTR_MAGA_OWN, ATTR_MAGA_Q_ICON, ATTR_TESTID, SEL_AGENT_RESPONSE, SEL_BUTTON_STEP_PLAN_CHIP,
  SEL_MAIN_CONTENT_BODY_SIDE_PANEL_BODY, SEL_STEP_ROWS_TRUE, SEL_SUBAGENT_TAB_CONVERSATION, SEL_SYSTEM_MESSAGE_ROW,
  SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV, SEL_TOOL_GROUP_COLLAPSIBLE_DIV, UI_AG_COLLAPSE_GHOST,
} from '../core/dom.mjs';
import { visitHostFibers, asText, hasDocument, hasWindow, isArray, isCallable, isNumeric, isString, trimText } from '../core/env.mjs';
import { createStreamIndicators } from './step-indicators.mjs';
import { createEosLeakQuarantine } from './eos-leak-quarantine.mjs';
import { createEvidenceFold } from './evidence-fold.mjs';
import { createCodeFoldController } from './step-stream-code-fold.mjs';

const ATTR_AG_HAS_PLAN_CHIP = 'data-ag-has-plan-chip', ATTR_AG_HAS_SUMMARY = 'data-ag-has-summary';
const ATTR_AG_INLINE_KIND = 'data-ag-inline-kind', ATTR_AG_INLINE_WORKED = 'data-ag-inline-worked';
const ATTR_MAGA_USER_COLLAPSED = 'data-maga-user-collapsed';
const SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE = 'button[data-testid="tool-group-collapsible"]';
const SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE_ARIA_EXPANDED_TRUE = 'button[data-testid="tool-group-collapsible"][aria-expanded="true"]';
const SEL_BUTTON_WORKED_FOR_COLLAPSIBLE = 'button[data-testid="worked-for-collapsible"]';
const SEL_EPHEMERAL_TOOL_STATUS_AG_ORBIT_DOTS_MAGA_RUNNING_1 = '[data-testid="ephemeral-tool-status"], .ag-orbit-dots, [data-maga-running="1"]';
const SEL_ROLE_COMBOBOX_ARIA_HASPOPUP = '[role="combobox"], [aria-haspopup]';
const SEL_SCOPE_AG_COLLAPSE_GHOST = ':scope > .ag-collapse-ghost';
const SEL_STEP_ROWS_TRUE_STEP_INDEX = '[data-step-rows="true"] > [data-step-index]';
const UI_AG_WORKED_INLINE_SUMMARY = 'ag-worked-inline-summary';

export function createStepStreamModule(rt) {
  const { FEAT, L, frame, state: rtState, setLeafText, syncAttrTargetSet } = rt;
  const userToggled = new WeakSet(), autoExpandBurst = new WeakMap(), workedKind = new WeakMap();
  const workedSummary = new WeakMap(), pendingProbes = new WeakSet(), openSnapshots = new WeakMap();
  const userToolGroupPref = new WeakMap(), autoCollapseToolBurst = new WeakMap();
  const programmaticToolCollapse = new WeakSet(), autoCollapsedToolGroups = new WeakSet();
  const autoCollapsedToolGroupRefs = new Set(), seenRunningToolGroups = new WeakSet();
  let stepRowCache = new WeakMap(), hasToolsRowCache = new WeakMap(), settledTurnActionCache = new WeakMap();
  let settledWorkedCache = new WeakMap(), lastStepTriggers = new Set();
  const dirtyRoots = new Set(), dirtyStepRoots = new Set(), seenTurns = new WeakSet();
  let hasSyncedOnce = false, needFullScan = true, prevPaneRoots = new Set(), prevPanes = null, prevActiveCount = 0, hadBrowserHole = false, paneDirty = true;
  const codeFold = createCodeFoldController({ FEAT, L, hasDomInvalidator: () => Boolean(rtState.hasDomInvalidator) });

  const descCountOf = (el) => el?.getElementsByTagName ? el.getElementsByTagName('*').length : 0;
  function probeWorkedBtn(btn, panes) {
    if (pendingProbes.has(btn)) return;
    pendingProbes.add(btn);
    if (tryToggleWorkedBtn(btn)) {
      frame(() => {
        pendingProbes.delete(btn);
        if (!rtState.disposed && FEAT.stepUnfold && btn.isConnected) classifyAndReconcileWorkedBtn(btn, panes);
      });
    } else pendingProbes.delete(btn);
  }

  function queryScoped(roots, sel) {
    if (!roots) return pageElements(sel);
    const out = [], seen = new Set();
    for (const r of roots) {
      if (!r?.isConnected) continue;
      if (r.matches?.(sel) && !seen.has(r)) { seen.add(r); out.push(r); }
      if (r.querySelectorAll) for (const el of findAll(r, sel)) if (!seen.has(el)) { seen.add(el); out.push(el); }
    }
    return out;
  }

  function syncScopedAttr(attr, desiredSet, scopeRoots) {
    if (!scopeRoots) { syncAttrTargetSet(attr, desiredSet); return; }
    for (const r of scopeRoots) {
      if (!r?.isConnected) continue;
      if (r.getAttribute && hasAttr(r, attr) && !desiredSet.has(r)) dropAttr(r, attr);
      if (r.querySelectorAll) for (const el of findAll(r, `[${attr}]`)) if (!desiredSet.has(el)) dropAttr(el, attr);
    }
    for (const el of desiredSet) if (el && readAttr(el, attr) !== '1') writeAttr(el, attr, '1');
  }

  function invalidateCachesForNode(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el || !el.closest) return;
    const stepEl = nearest(el, SEL_STEP_ROWS_TRUE_STEP_INDEX);
    if (stepEl) { stepRowCache.delete(stepEl); dirtyStepRoots.add(stepEl); }
    const stepRows = nearest(el, SEL_STEP_ROWS_TRUE);
    if (stepRows) hasToolsRowCache.delete(stepRows);
    const turn = nearest(el, SEL_AGENT_RESPONSE);
    if (turn) {
      settledTurnActionCache.delete(turn); dirtyRoots.add(turn);
      if (prevPaneRoots.size && !Array.from(prevPaneRoots).some((r) => r.contains?.(turn))) paneDirty = true;
    } else if (el === document.body || el.id === 'root' || (el.querySelector && findOne(el, SEL_AGENT_RESPONSE))) {
      needFullScan = true; paneDirty = true;
    } else { dirtyRoots.add(el); paneDirty = true; }
    const workedWrap = nearest(el, '[data-ag-inline-stream="true"]');
    const workedBtn =
      (workedWrap && findOne(workedWrap, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE)) || nearest(el, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE);
    if (workedBtn) settledWorkedCache.delete(workedBtn);
    codeFold.invalidateCodeBlock(el);
    eosLeakQuarantine?.invalidateNode?.(el);
    evidenceFold?.invalidateNode?.(el);
  }

  function resolveScopeBucket(el, panes) {
    const vp = el && el.closest
      ? nearest(el, '[data-testid="autoscroll-viewport"], [data-testid="conversation-view"], [data-testid="subagent-tab-conversation"]')
      : null;
    if (vp) return vp;
    if (panes) {
      for (let i = 0; i < panes.length; i += 1) { if (panes[i].root && panes[i].root.contains(el)) return panes[i].root; }
    }
    return document;
  }

  function buildPerPaneTailSet(nodes, panes, tailCount = 2) {
    const tail = new Set(), byScope = new Map();
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i], scope = resolveScopeBucket(n, panes);
      let list = byScope.get(scope);
      if (!list) { list = []; byScope.set(scope, list); }
      list.push(n);
    }
    for (const list of byScope.values()) {
      for (let i = Math.max(0, list.length - tailCount); i < list.length; i += 1) { tail.add(list[i]); }
    }
    return tail;
  }

  function turnHasActiveFiberStep(turn) {
    if (!turn || !turn.querySelectorAll) return false;
    for (const tg of findAll(turn, SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE)) { if (toolGroupHasActiveRunningStep(tg)) return true; }
    for (const wb of findAll(turn, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE)) { if (findWorkedCollapsibleFiberActive(wb)) return true; }
    return false;
  }

  function featureEnabled(attr, pref) {
    if (hasDocument() && readAttr(document.documentElement, attr) === '0') return false;
    try { return !hasWindow() || window.__agyStudioPrefs?.get?.()?.[pref] !== false; } catch { return true; }
  }
  const isCollapseToolDetailsEnabled = () => featureEnabled('data-agy-collapse-tool-details', 'collapseToolDetails');
  const isQuarantineEosLeaksEnabled = () => featureEnabled('data-agy-quarantine-eos-leaks', 'quarantineEosLeaks');
  const isAutoFoldEvidenceEnabled = () => featureEnabled('data-agy-auto-fold-evidence', 'autoFoldEvidence');
  const eosLeakQuarantine = createEosLeakQuarantine({
    isEnabled: isQuarantineEosLeaksEnabled, L, hasDomInvalidator: () => Boolean(rtState.hasDomInvalidator),
  });
  const evidenceFold = createEvidenceFold({
    isEnabled: isAutoFoldEvidenceEnabled, L, hasDomInvalidator: () => Boolean(rtState.hasDomInvalidator),
  });

  function findToolGroupFiberSteps(btn) {
    try {
      return visitHostFibers(8, fiber => { const steps = fiber.memoizedProps?.steps; return isArray(steps) && steps; }, btn, { ancestors: true });
    } catch { return null; }
  }

  const ACTIVE_STEP_STATUS_RE = /^(?:CORTEX_STEP_STATUS_)?(?:PENDING|RUNNING|GENERATING|QUEUED)$/;

  function toolGroupHasActiveRunningStep(btn) {
    const steps = findToolGroupFiberSteps(btn);
    if (steps?.some(s => [1, 2, 8].includes(s?.status) || ACTIVE_STEP_STATUS_RE.test(s?.status || ''))) return true;
    const panel = btn?.nextElementSibling;
    if (panel && (!panel.classList || !panel.classList.contains(UI_AG_COLLAPSE_GHOST)) && panel.querySelector) {
      if (findOne(panel, SEL_EPHEMERAL_TOOL_STATUS_AG_ORBIT_DOTS_MAGA_RUNNING_1)) { return true; }
    }
    return false;
  }

  function toolGroupHasWaitingStep(btn) {
    if (!btn) return false;
    const steps = findToolGroupFiberSteps(btn), foundFiberSteps = Boolean(steps);
    if (steps?.some((s) => s && (s.status === 9 || s.status === 'WAITING' || s.status === 'CORTEX_STEP_STATUS_WAITING' || (s.requestedInteraction && (s.status == null || [1, 2, 8].includes(s.status)))))) return true;
    const panel = btn.nextElementSibling;
    if (panel && !panel.classList?.contains(UI_AG_COLLAPSE_GHOST) && panel.querySelector) {
      if (findOne(panel, 'button:is([data-testid*="accept"],[data-testid*="allow"],[data-testid*="approve"],[data-testid*="reject"],[data-testid*="deny"],[data-testid*="confirm"],[data-testid*="submit"]),[role="radiogroup"]')) return true;
      if (!foundFiberSteps && findOne(panel, 'textarea, input:not([type="hidden"]):not([type="checkbox"])')) return true;
    }
    return false;
  }

  function isToolGroupManuallyCollapsed(btn) {
    return userToolGroupPref.get(btn) === 'closed' || readAttr(btn, ATTR_MAGA_USER_COLLAPSED) === '1';
  }

  function tryAutoCollapseToolGroup(btn) {
    if (rtState.disposed || !isCollapseToolDetailsEnabled() || !btn || !btn.isConnected) return false;
    if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true') return false;
    if (userToolGroupPref.get(btn) === 'open') return false;
    if (toolGroupHasWaitingStep(btn)) return false;
    if (toolGroupHasActiveRunningStep(btn)) { seenRunningToolGroups.add(btn); return false; }
    if (seenRunningToolGroups.has(btn)) { seenRunningToolGroups.delete(btn); }
    const now = Date.now(), prev = autoCollapseToolBurst.get(btn);
    const count = prev && now - prev.lastTs < 1500 ? prev.count : 0;
    if (count >= 6) return false;
    autoCollapseToolBurst.set(btn, { count: count + 1, lastTs: now });
    openSnapshots.delete(btn);
    programmaticToolCollapse.add(btn);
    autoCollapsedToolGroups.add(btn);
    autoCollapsedToolGroupRefs.add(btn);
    btn.click();
    return true;
  }

  function reconcileToolGroupButtons(root = document) {
    if (rtState.disposed || !isCollapseToolDetailsEnabled() || !root) return;
    const reopenIfWaiting = (btn) => {
      if (autoCollapsedToolGroups.has(btn) && !isToolGroupManuallyCollapsed(btn) && toolGroupHasWaitingStep(btn)) {
        autoCollapsedToolGroups.delete(btn); autoCollapsedToolGroupRefs.delete(btn); btn.click();
      }
    };
    if (root.matches?.(SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE)) {
      const exp = readAttr(root, ATTR_ARIA_EXPANDED);
      if (exp === 'true') tryAutoCollapseToolGroup(root);
      else if (exp === 'false') reopenIfWaiting(root);
    }
    if (!root.querySelectorAll) return;
    for (const btn of findAll(root, SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE_ARIA_EXPANDED_TRUE)) tryAutoCollapseToolGroup(btn);
    for (const btn of Array.from(autoCollapsedToolGroupRefs)) {
      if (!btn?.isConnected) { autoCollapsedToolGroupRefs.delete(btn); continue; }
      if (root !== document && isCallable(root.contains) && !root.contains(btn)) continue;
      if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'false') { autoCollapsedToolGroupRefs.delete(btn); continue; }
      reopenIfWaiting(btn);
    }
  }

  function resolveWorkedStreamHost(btn) {
    if (!btn || !btn.parentElement) return null;
    const p = btn.parentElement;
    if (p.nextElementSibling && !p.classList.contains('flex')) return p;
    if (p.parentElement && p.parentElement.tagName === 'DIV' && p.nextElementSibling) { return p.parentElement; }
    return p;
  }

  function resolveWorkedPanel(btn) {
    if (!btn || !btn.parentElement) return null;
    const p = btn.parentElement;
    return p.classList.contains('flex') ? p.nextElementSibling : btn.nextElementSibling;
  }

  const STANDALONE_STEP_TRIGGER_SEL =
    '[data-step-rows="true"] > [data-step-index] > div > div > div[role="button"][aria-expanded], [data-maga-step-trigger="1"]';

  function readStepRowText(el) {
    if (!el) return '';
    if (el.getAttribute && readAttr(el, 'role') === 'button') {
      const titleRoot = findOne(el, ':scope > div:first-of-type') || el;
      const chunks = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
          if (t) chunks.push(t);
          return;
        }
        if (node.nodeType === 1 && asText(node.tagName).toLowerCase() !== 'svg') {
          for (let ch = node.firstChild; ch; ch = ch.nextSibling) walk(ch);
        }
      };
      walk(titleRoot);
      const joined = chunks.join(' ').replace(/\s+/g, ' ').trim();
      if (joined) return joined;
    }
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  const PROSE_EXCL_SEL = `button, [role="button"], ${SEL_SYSTEM_MESSAGE_ROW}, ${SEL_THINKING_COLLAPSIBLE_TRIGGER_DIV}, ${SEL_TOOL_GROUP_COLLAPSIBLE_DIV}, [data-maga-step-trigger="1"] + div, [data-step-rows="true"] > [data-step-index] > div > div > div[role="button"][aria-expanded] + div`;
  function panelHasIntermediateProse(panel) {
    if (!panel?.querySelectorAll) return false;
    for (const el of findAll(panel, '[data-testid="planner-response-text"], [data-markdown-root], .select-text, .prose, .markdown')) {
      if (!(el.textContent || '').trim()) continue;
      const excl = nearest(el, PROSE_EXCL_SEL);
      if (excl && panel.contains(excl)) continue;
      return true;
    }
    return false;
  }

  function extractWorkedToolsSummary(panel) {
    if (!panel || !panel.querySelectorAll) return '';
    let els = Array.from( findAll(panel, `[data-testid="tool-group-collapsible"], ${STANDALONE_STEP_TRIGGER_SEL}`)).filter((el) => {
      const toolPanel = nearest(el, SEL_TOOL_GROUP_COLLAPSIBLE_DIV);
      return !(toolPanel && panel.contains(toolPanel));
    });
    if (!els.length) { els = Array.from(findAll(panel, '[data-testid="system-message-row"] button')); }
    const seen = new Set(), parts = [];
    for (const el of els) {
      let txt = readStepRowText(el);
      txt = txt.replace(/\s*\d+[ms](?:\s+\d+s)?$/, '').trim();
      if (!txt || seen.has(txt)) continue;
      seen.add(txt);
      parts.push(txt);
    }
    if (!parts.length) return '';
    const joined = parts.join(' · ');
    return joined.length > 46 ? `${joined.slice(0, 45).trimEnd()}…` : joined;
  }

  function applyWorkedInlineSummary(btn, summaryText) {
    if (!btn) return;
    let span = findOne(btn, ':scope > .ag-worked-inline-summary');
    const clean = trimText(summaryText);
    if (!clean) {
      if (hasAttr(btn, ATTR_AG_HAS_SUMMARY)) dropAttr(btn, ATTR_AG_HAS_SUMMARY);
      if (span) span.remove();
      return;
    }
    const nativeSpan = Array.from(btn.children || []).find(
      (ch) => ch.tagName === 'SPAN' && !ch.classList.contains(UI_AG_WORKED_INLINE_SUMMARY)
    );
    const nativeText = nativeSpan
      ? nativeSpan.textContent || ''
      : Array.from(btn.childNodes || [])
          .filter((n) => n !== span && !(n.classList && n.classList.contains(UI_AG_WORKED_INLINE_SUMMARY)))
          .map((n) => n.textContent || '')
          .join(' ');
    const durMatch = nativeText.match(/\b(\d+[hms](?:\s+\d+s)?)\b/);
    const duration = durMatch ? durMatch[1] : '';
    const finalSummary = duration ? `${clean} · ${duration}` : clean;
    if (readAttr(btn, ATTR_AG_HAS_SUMMARY) !== '1') { writeAttr(btn, ATTR_AG_HAS_SUMMARY, '1'); }
    if (!span) {
      span = newElement('span', { className: UI_AG_WORKED_INLINE_SUMMARY });
      if (isCallable(rt.markOwn)) rt.markOwn(span); else writeAttr(span, ATTR_MAGA_OWN, '1');
      const chevron = findOne(btn, ':scope > svg:last-of-type');
      if (chevron) btn.insertBefore(span, chevron); else appendNode(btn, span);
    }
    setLeafText(span, finalSummary);
  }

  function findWorkedCollapsibleFiberActive(btn) {
    if (!btn) return false;
    try {
      const fk = reactFiberKey(btn);
      let f = fk ? btn[fk] : null;
      for (let i = 0; i < 6 && f; i += 1, f = f.return) {
        const p = f.memoizedProps;
        if (p && (p.isActive === true || p.triggerVisible === false)) return true;
      }
    } catch {}
    return false;
  }

  function isWorkedTurnActive(btn, panel, panesArg) {
    if (btn && (btn.classList?.contains?.('hidden') || findWorkedCollapsibleFiberActive(btn))) { return true; }
    if (panel && panel.querySelector && findOne(panel, SEL_EPHEMERAL_TOOL_STATUS_AG_ORBIT_DOTS_MAGA_RUNNING_1)) { return true; }
    const subConv = btn && btn.closest ? nearest(btn, SEL_SUBAGENT_TAB_CONVERSATION) : null;
    if (subConv && readAttr(subConv, ATTR_AGY_SUB_ACTIVE) === '1') {
      const subWorked = findAll(subConv, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE);
      if (subWorked.length > 0 && subWorked[subWorked.length - 1] === btn) { return true; }
    }
    const resp = btn && btn.closest ? nearest(btn, SEL_AGENT_RESPONSE) : null;
    if (!resp) return false;
    const panes = panesArg || collectPanes();
    for (const p of panes) {
      if (!p.root.contains(resp)) continue;
      if (p.lastTurn !== resp) return false;
      return Boolean(p.isGenerating);
    }
    return false;
  }

  function tryToggleWorkedBtn(btn) {
    if (rtState.disposed || !FEAT.stepUnfold || !btn || !btn.isConnected) return false;
    const now = Date.now(), prev = autoExpandBurst.get(btn);
    const count = prev && now - prev.lastTs < 1500 ? prev.count : 0;
    if (count >= 6) return false;
    autoExpandBurst.set(btn, { count: count + 1, lastTs: now });
    btn.click();
    return true;
  }

  function classifyAndReconcileWorkedBtn(btn, panesArg) {
    if (rtState.disposed || !FEAT.stepUnfold || !btn || !btn.isConnected) return;
    if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true') return;
    const wrap = resolveWorkedStreamHost(btn), panel = resolveWorkedPanel(btn);
    if (panelHasIntermediateProse(panel)) {
      workedKind.set(btn, 'prose');
      if (wrap && readAttr(wrap, ATTR_AG_INLINE_KIND) !== 'prose') { writeAttr(wrap, ATTR_AG_INLINE_KIND, 'prose'); }
      applyWorkedInlineSummary(btn, '');
      return;
    }
    if (isWorkedTurnActive(btn, panel, panesArg)) {
      workedKind.delete(btn);
      applyWorkedInlineSummary(btn, '');
      if (wrap && hasAttr(wrap, ATTR_AG_INLINE_KIND)) dropAttr(wrap, ATTR_AG_INLINE_KIND);
      return;
    }
    const summary = extractWorkedToolsSummary(panel);
    if (summary) workedSummary.set(btn, summary);
    const finalSummary = workedSummary.get(btn) || '';
    applyWorkedInlineSummary(btn, finalSummary);
    workedKind.set(btn, 'tools');
    if (wrap && readAttr(wrap, ATTR_AG_INLINE_KIND) !== 'tools') { writeAttr(wrap, ATTR_AG_INLINE_KIND, 'tools'); }
    if (!userToggled.has(btn)) { tryToggleWorkedBtn(btn); }
  }

  const isTrustedClick = isCallable(rt.isTrustedClick) ? rt.isTrustedClick : (e) => Boolean(e && e.isTrusted);
  const onDocClick = (e) => {
    if (!isTrustedClick(e)) return;
    const btn = nearest(e.target, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE);
    if (btn) {
      userToggled.add(btn);
      settledWorkedCache.delete(btn);
      invalidateCachesForNode(btn);
    }
    const toolBtn = nearest(e.target, SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE);
    if (toolBtn) {
      programmaticToolCollapse.delete(toolBtn);
      autoCollapsedToolGroups.delete(toolBtn);
      autoCollapsedToolGroupRefs.delete(toolBtn);
      const nextPref = readAttr(toolBtn, ATTR_ARIA_EXPANDED) === 'true' ? 'closed' : 'open';
      userToolGroupPref.set(toolBtn, nextPref);
      if (nextPref === 'closed') {
        const openPanel = toolBtn.nextElementSibling;
        if (openPanel && !openPanel.classList.contains(UI_AG_COLLAPSE_GHOST)) {
          const rectH = openPanel.getBoundingClientRect ? rectOf(openPanel).height : 0;
          openSnapshots.set(toolBtn, { panel: openPanel, height: Math.ceil(rectH || openPanel.scrollHeight || 0) });
        }
        writeAttr(toolBtn, ATTR_MAGA_USER_COLLAPSED, '1');
      } else { dropAttr(toolBtn, ATTR_MAGA_USER_COLLAPSED); }
      invalidateCachesForNode(toolBtn);
    } else if (e.target && e.target.closest) { invalidateCachesForNode(e.target); }
  };
  bindEvent(document, 'click', onDocClick, true);

  function captureOpenToolPanels(scopeRoots = null) {
    const openBtns = queryScoped(scopeRoots, SEL_BUTTON_TOOL_GROUP_COLLAPSIBLE_ARIA_EXPANDED_TRUE);
    for (const btn of openBtns) {
      const panel = btn.nextElementSibling;
      if (!panel || panel.classList.contains(UI_AG_COLLAPSE_GHOST)) continue;
      const snap = openSnapshots.get(btn);
      if (!snap || snap.panel !== panel) openSnapshots.set(btn, { panel });
    }
  }

  function isCollapseMotionOff() {
    if (hasDocument() && readAttr(document.documentElement, ATTR_AGY_MOTION) === 'off') { return true; }
    try { return Boolean(hasWindow() && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches); } catch { return false; }
  }

  function animateCollapseIfNeeded(btn) {
    const snap = openSnapshots.get(btn);
    if (!snap) return;
    openSnapshots.delete(btn);
    if (isCollapseMotionOff()) return;
    if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'false') return;
    const parent = btn.parentElement;
    if (!parent || findOne(parent, SEL_SCOPE_AG_COLLAPSE_GHOST)) return;
    const src = snap.panel;
    if (!src || !src.firstChild) return;
    if (isNumeric(snap.height) && snap.height <= 8) return;
    const ghost = newElement('div');
    ghost.className = `${src.className} ag-collapse-ghost`;
    writeAttr(ghost, ATTR_ARIA_HIDDEN, 'true');
    for (const n of Array.from(src.childNodes)) appendNode(ghost, n.cloneNode(true));
    findAll(ghost, '[id]').forEach((el) => dropAttr(el, 'id'));
    ghost.style.maxHeight = `${Math.min(snap.height > 8 ? snap.height : 360, 360)}px`;
    btn.insertAdjacentElement('afterend', ghost);
    let cleaned = false, startRaf = 0;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (startRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(startRaf);
      startRaf = 0;
      unbindEvent(ghost, 'transitionend', onEnd);
      if (ghost.parentNode) ghost.remove();
    };
    const onEnd = (ev) => {
      if (ev && ev.target === ghost && (ev.propertyName === 'transform' || ev.propertyName === 'opacity')) cleanup();
    };
    bindEvent(ghost, 'transitionend', onEnd);
    if (typeof requestAnimationFrame === 'function') {
      startRaf = requestAnimationFrame(() => {
        startRaf = 0;
        if (!cleaned && ghost.isConnected) ghost.classList.add('is-collapsing');
      });
    } else { ghost.classList.add('is-collapsing'); }
    setTimeout(cleanup, 220); /* intentionally untracked: must also run after dispose */
  }

  const { collectPanes, turnHasWorkingHeading, syncRunningToolIndicators, syncInlinePillBoundaries,
    restoreInlinePillBoundaries, stopTimers } = createStreamIndicators(rt, invalidateCachesForNode, STANDALONE_STEP_TRIGGER_SEL, readStepRowText, queryScoped);

  /* ==========================================================================
   * 4b. Long Code Block Folding & Sticky Header (delegated to step-stream-code-fold.mjs)
   * ========================================================================== */
  const { syncCodeBlocks, teardownCodeBlocks } = codeFold;

  const SKIP_ACTION_TIDS = new Set([
    'worked-for-collapsible', 'tool-group-collapsible', 'progress-updates-collapsible',
    'step-plan-chip', 'changed-files-card-review', 'markdown-table-menu', 'thinking-collapsible-trigger',
  ]);

  const generatingTurns = panes => new Set(panes.filter(p => p.isGenerating && p.lastTurn).map(p => p.lastTurn));

  function syncActionCardFlags(panesArg, stepTriggersArg, scopeRoots = null) {
    const panes = panesArg || collectPanes(), stepTriggers = stepTriggersArg || lastStepTriggers;
    const activeLastTurns = generatingTurns(panes), actionCards = new Set(), actionCardWraps = new Set();
    const CHROME_RE = /\b(?:border|rounded-(?:md|lg|xl)|bg-(?:muted|secondary|card|accent|background|zinc|neutral|stone|slate))\b/;
    const ACTION_CARD_RE = /(?:^|\b)(?:Ran|Running)\b|已运行|正在运行|Exited with code/i;
    const turns = queryScoped(scopeRoots, SEL_AGENT_RESPONSE), tailTurns = buildPerPaneTailSet(turns, panes, 2);
    const trustDomInvalidator = Boolean(rtState.hasDomInvalidator);
    for (let ti = 0; ti < turns.length; ti += 1) {
      const turn = turns[ti];
      const isTail = tailTurns.has(turn) || activeLastTurns.has(turn);
      const subConv = turn.closest ? nearest(turn, SEL_SUBAGENT_TAB_CONVERSATION) : null;
      const subActive = Boolean(subConv && readAttr(subConv, ATTR_AGY_SUB_ACTIVE) === '1');
      const childCount = turn.childElementCount, firstChild = turn.firstElementChild;
      const lastChild = turn.lastElementChild;
      const cached = !isTail && !subActive ? settledTurnActionCache.get(turn) : null;
      let descCount = 0, textLen = 0;
      let cacheHit = Boolean(
        cached && cached.childCount === childCount && cached.firstChild === firstChild && cached.lastChild === lastChild &&
          cached.cards.every((c) => c.isConnected && !hasAttr(c, ATTR_MAGA_OWN) && !stepTriggers.has(c))
      );
      if (!trustDomInvalidator) {
        descCount = descCountOf(turn);
        textLen = (turn.textContent || '').length;
        cacheHit = cacheHit && cached.descCount === descCount && cached.textLen === textLen;
      }
      if (cacheHit) {
        for (const btn of cached.cards) {
          actionCards.add(btn);
          if (cached.wrapCandidates.has(btn) && readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true' && btn.parentElement) {
            actionCardWraps.add(btn.parentElement);
          }
        }
        continue;
      }
      const turnCards = [], turnWrapCandidates = new Set();
      findAll(turn, ':is(button, [role="button"])').forEach((btn) => {
        if (hasAttr(btn, ATTR_MAGA_OWN) || stepTriggers.has(btn)) return;
        if (SKIP_ACTION_TIDS.has(readAttr(btn, ATTR_TESTID))) return;
        if (btn.matches(SEL_ROLE_COMBOBOX_ARIA_HASPOPUP)) return;
        if (
          nearest(btn,
            '[data-markdown-root], [data-testid="planner-response-text"], .context-scope-mention, [data-maga-own], [data-testid="changed-files-card"], [data-testid="tool-group-collapsible"] + div'
          )
        ) { return; }
        if (findOne(btn, 'pre, table')) return;
        const cls = isString(btn.className) ? btn.className : '', p = btn.parentElement;
        const pCls = p && isString(p.className) ? p.className : '';
        const hasCardChrome = CHROME_RE.test(cls) || CHROME_RE.test(pCls);
        if (!hasCardChrome) return;
        const txt = readStepRowText(btn);
        if (!txt || txt.length > 240 || !ACTION_CARD_RE.test(txt)) return;
        actionCards.add(btn);
        turnCards.push(btn);
        if (
          p && p.tagName === 'DIV' && !hasAttr(p, ATTR_MAGA_OWN) && p.children && p.children.length === 1 && CHROME_RE.test(pCls) &&
          !findOne(p, 'p, pre, [data-markdown-root], [data-testid="planner-response-text"], [data-testid="changed-files-card"]' )
        ) { turnWrapCandidates.add(btn); if (readAttr(btn, ATTR_ARIA_EXPANDED) !== 'true') { actionCardWraps.add(p); } }
      });
      if (
        !isTail && !subActive && !turnHasWorkingHeading(turn) &&
        !findOne(turn, '[data-maga-running="1"], [data-testid="ephemeral-tool-status"], .ag-orbit-dots') &&
        !turnHasActiveFiberStep(turn)
      ) {
        settledTurnActionCache.set(turn, {
          childCount, firstChild, lastChild, descCount, textLen, cards: turnCards, wrapCandidates: turnWrapCandidates,
        });
      } else { settledTurnActionCache.delete(turn); }
    }
    syncScopedAttr('data-maga-action-card', actionCards, scopeRoots);
    syncScopedAttr('data-maga-action-card-wrap', actionCardWraps, scopeRoots);
  }

  function syncCustomDomFlags({ composerOnly = false, panes: panesArg = null, deferActionCards = false, scopeRoots = null, stepScope = null } = {}) {
    if (!scopeRoots) {
      const editorWraps = new Set();
      pageElements('#antigravity\\.agentSidePanelInputBox [data-lexical-editor="true"]').forEach((ed) => {
        if (ed.parentElement && ed.parentElement.tagName === 'DIV') editorWraps.add(ed.parentElement);
      });
      syncAttrTargetSet(ATTR_MAGA_EDITOR_WRAP, editorWraps);
    }
    if (composerOnly) return;
    const panes = panesArg || collectPanes(), activeLastTurns = generatingTurns(panes), qIcons = new Set();
    const qScope = stepScope || scopeRoots;
    queryScoped(qScope, '.rounded-xl.border > div.border-b > svg > path[d^="M477.92-295.77"]').forEach((p) => {
      if (p.parentElement) qIcons.add(p.parentElement);
    });
    syncScopedAttr(ATTR_MAGA_Q_ICON, qIcons, qScope);
    const stepTriggers = new Set(), stepStatics = new Set();
    function findStepRow(step, trigger) {
      const selector = trigger ? 'div[role="button"][aria-expanded]' : 'div.flex-col > div.group.select-none';
      for (const el of findAll(step, selector)) {
        if (hasAttr(el, ATTR_MAGA_OWN) || nearest(el, STEP_EXCLUDE_ANCESTOR_SEL) || findOne(el, 'pre, table')) continue;
        if (el.parentElement?.firstElementChild !== el) continue;
        if (!trigger) {
          if (findOne(el, '.shimmer-text-mask')) return el;
          continue;
        }
        if (el.parentElement.tagName !== 'DIV' || el.matches(SEL_ROLE_COMBOBOX_ARIA_HASPOPUP)) continue;
        const panel = nearest(el, '[role="button"][aria-expanded] + div');
        if (!panel || !step.contains(panel)) return el;
      }
      return null;
    }
    const STEP_EXCLUDE_ANCESTOR_SEL =
      '[data-markdown-root], [data-testid="planner-response-text"], [data-testid="changed-files-card"], [data-testid="system-message-row"], [data-testid="tool-group-collapsible"] + div, .context-scope-mention, [data-maga-own]';
    const stepNodes = queryScoped(stepScope || scopeRoots, SEL_STEP_ROWS_TRUE_STEP_INDEX);
    const tailSteps = buildPerPaneTailSet(stepNodes, panes, 4);
    const trustDomInvalidator = Boolean(rtState.hasDomInvalidator);
    for (let i = 0; i < stepNodes.length; i += 1) {
      const stepEl = stepNodes[i], childCount = stepEl.childElementCount, firstChild = stepEl.firstElementChild;
      const descCount = trustDomInvalidator ? 0 : descCountOf(stepEl);
      const isTail = tailSteps.has(stepEl), cached = !isTail ? stepRowCache.get(stepEl) : null;
      if (
        cached && cached.childCount === childCount && cached.firstChild === firstChild &&
        (trustDomInvalidator || cached.descCount === descCount)
      ) {
        if (cached.kind === 'prose' && cached.node?.isConnected && stepEl.contains(cached.node)) { continue; }
        if (
          cached.kind === 'trigger' && cached.node?.isConnected && stepEl.contains(cached.node) &&
          !hasAttr(cached.node, ATTR_MAGA_OWN)
        ) { stepTriggers.add(cached.node); continue; }
        if (cached.kind === 'button' && cached.node?.isConnected && stepEl.contains(cached.node)) { continue; }
        if (cached.kind === 'none') { continue; }
      }
      const proseMarker = findOne(stepEl,
        '[data-testid="planner-response-text"], [data-markdown-root], [data-testid="changed-files-card"], [data-testid="system-message-row"]'
      );
      if (proseMarker) {
        stepRowCache.set(stepEl, { kind: 'prose', node: proseMarker, childCount, firstChild, descCount });
        continue;
      }
      const base = { childCount, firstChild, descCount }, trigger = findStepRow(stepEl, true);
      if (trigger) {
        stepTriggers.add(trigger);
        stepRowCache.set(stepEl, { kind: 'trigger', node: trigger, ...base });
        continue;
      }
      const button = findOne(stepEl, 'button, [role="button"]');
      if (button) { stepRowCache.set(stepEl, { kind: 'button', node: button, ...base }); continue; }
      const row = findStepRow(stepEl, false);
      if (row) { stepStatics.add(row); stepRowCache.delete(stepEl); }
      else stepRowCache.set(stepEl, { kind: 'none', node: null, ...base });
    }
    if (stepScope || scopeRoots) {
      const sc = stepScope || scopeRoots;
      for (const t of Array.from(lastStepTriggers)) {
        if (!t.isConnected || Array.from(sc).some((r) => r.contains?.(t))) lastStepTriggers.delete(t);
      }
      for (const t of stepTriggers) lastStepTriggers.add(t);
    } else { lastStepTriggers = stepTriggers; }
    syncScopedAttr('data-maga-step-trigger', stepTriggers, stepScope || scopeRoots);
    syncScopedAttr('data-maga-step-static', stepStatics, stepScope || scopeRoots);
    const rowsWithStepTrigger = new Set();
    for (const tr of lastStepTriggers) {
      const sr = tr.closest && nearest(tr, SEL_STEP_ROWS_TRUE);
      if (sr) rowsWithStepTrigger.add(sr);
    }
    const hasToolsRows = new Set(), stepRowContainers = queryScoped(scopeRoots, SEL_STEP_ROWS_TRUE);
    const tailRows = buildPerPaneTailSet(stepRowContainers, panes, 2);
    for (let i = 0; i < stepRowContainers.length; i += 1) {
      const row = stepRowContainers[i];
      if (rowsWithStepTrigger.has(row)) { hasToolsRows.add(row); continue; }
      const childCount = row.childElementCount, firstChild = row.firstElementChild, lastChild = row.lastElementChild;
      const descCount = trustDomInvalidator ? 0 : descCountOf(row);
      const turn = row.closest ? nearest(row, SEL_AGENT_RESPONSE) : null;
      const isTail = tailRows.has(row) || Boolean(turn && activeLastTurns.has(turn));
      const cached = !isTail ? hasToolsRowCache.get(row) : null;
      if (
        cached && cached.childCount === childCount && cached.firstChild === firstChild && cached.lastChild === lastChild &&
        (trustDomInvalidator || cached.descCount === descCount)
      ) { if (cached.hasTools) hasToolsRows.add(row); continue; }
      const hasTools = Boolean(
        findOne(row,
          '[data-testid="tool-group-collapsible"], :scope > [data-step-index] > div > div > div[role="button"][aria-expanded], [data-maga-step-trigger="1"]'
        )
      );
      if (hasTools) hasToolsRows.add(row);
      if (!isTail) { hasToolsRowCache.set(row, { childCount, firstChild, lastChild, descCount, hasTools }); } else { hasToolsRowCache.delete(row); }
    }
    syncScopedAttr(ATTR_MAGA_HAS_TOOLS, hasToolsRows, scopeRoots);
    if (!scopeRoots || hadBrowserHole || queryScoped(scopeRoots, '[data-browser-hole="true"]').length) {
      const browserHoles = new Set();
      pageElements('[data-browser-hole="true"]').forEach((hole) => {
        const host = nearest(hole, SEL_MAIN_CONTENT_BODY_SIDE_PANEL_BODY);
        if (host) browserHoles.add(host);
      });
      hadBrowserHole = browserHoles.size > 0;
      syncAttrTargetSet(ATTR_MAGA_HAS_BROWSER_HOLE, browserHoles);
    }
    if (!deferActionCards) { syncActionCardFlags(panes, lastStepTriggers, scopeRoots); }
  }

  function handleAriaExpandedMutation(t) {
    if (!t || !t.getAttribute) return;
    invalidateCachesForNode(t);
    const testid = readAttr(t, ATTR_TESTID);
    if (testid === 'worked-for-collapsible') {
      settledWorkedCache.delete(t);
      if (FEAT.stepUnfold && readAttr(t, ATTR_ARIA_EXPANDED) === 'false' && !userToggled.has(t)) {
        if (workedKind.get(t) === 'tools') { applyWorkedInlineSummary(t, workedSummary.get(t) || ''); return; }
        frame(() => {
          if (rtState.disposed || !FEAT.stepUnfold || !t.isConnected) return;
          if (readAttr(t, ATTR_ARIA_EXPANDED) !== 'false' || userToggled.has(t)) return;
          const kind = workedKind.get(t);
          if (kind === 'tools') { applyWorkedInlineSummary(t, workedSummary.get(t) || ''); return; }
          if (kind === 'prose') { tryToggleWorkedBtn(t); return; }
          probeWorkedBtn(t);
        });
      }
      return;
    }
    if (testid === 'tool-group-collapsible') {
      const exp = readAttr(t, ATTR_ARIA_EXPANDED);
      if (exp === 'true') {
        if (t.parentElement) findAll(t.parentElement, SEL_SCOPE_AG_COLLAPSE_GHOST).forEach((g) => g.remove());
        tryAutoCollapseToolGroup(t);
      } else if (exp === 'false') {
        if (programmaticToolCollapse.delete(t)) { openSnapshots.delete(t); return; }
        if (autoCollapsedToolGroups.has(t) && !isToolGroupManuallyCollapsed(t) && toolGroupHasWaitingStep(t)) {
          autoCollapsedToolGroups.delete(t); autoCollapsedToolGroupRefs.delete(t); t.click(); return;
        }
        if (FEAT.collapseAnim) animateCollapseIfNeeded(t);
      }
    }
  }

  function teardownWorkedInlineState() {
    settledWorkedCache = new WeakMap();
    pageElements('.ag-worked-inline-summary').forEach((el) => el.remove());
    for (const a of [ATTR_AG_INLINE_STREAM, ATTR_AG_INLINE_KIND, ATTR_AG_HAS_PLAN_CHIP, ATTR_AG_INLINE_WORKED, ATTR_AG_HAS_SUMMARY]) {
      pageElements(`[${a}]`).forEach((el) => dropAttr(el, a));
    }
  }

  function sync(opts = null) {
    if (rtState.disposed) return;
    if (opts?.mutations) {
      for (const m of opts.mutations) {
        if (m.target) invalidateCachesForNode(m.target);
        if (m.addedNodes) for (const n of m.addedNodes) if (n?.nodeType === 1) invalidateCachesForNode(n);
      }
    }
    const trustDomInvalidator = Boolean(rtState.hasDomInvalidator);
    const canReusePanes = hasSyncedOnce && trustDomInvalidator && !needFullScan && prevPanes?.length;
    const panes = collectPanes(canReusePanes ? prevPanes : null, paneDirty), activeLastTurns = generatingTurns(panes);
    paneDirty = false;
    prevPanes = panes;
    const paneChanged = panes.length !== prevPaneRoots.size || panes.some((p) => !prevPaneRoots.has(p.root));
    if (paneChanged) { prevPaneRoots = new Set(panes.map((p) => p.root)); needFullScan = true; }
    for (const p of panes) { if (p.lastTurn && !seenTurns.has(p.lastTurn)) { seenTurns.add(p.lastTurn); dirtyRoots.add(p.lastTurn); } }
    const explicitRoots = opts?.dirtyRoots ? new Set(opts.dirtyRoots) : null;
    const useScoped = Boolean(explicitRoots || (hasSyncedOnce && trustDomInvalidator && !needFullScan));
    let scopeRoots = null, stepScope = null;
    if (useScoped) {
      scopeRoots = explicitRoots || new Set();
      if (!explicitRoots) {
        for (const r of dirtyRoots) if (r && r.isConnected) scopeRoots.add(r);
        for (const t of activeLastTurns) if (t && t.isConnected) scopeRoots.add(t);
      }
      if (!explicitRoots && dirtyStepRoots.size && dirtyRoots.size <= 1) {
        const ss = new Set();
        for (const s of dirtyStepRoots) if (s && s.isConnected) ss.add(s);
        if (ss.size) stepScope = ss;
      }
    } else {
      hasSyncedOnce = true; needFullScan = false;
      for (const t of pageElements(SEL_AGENT_RESPONSE)) seenTurns.add(t);
    }
    dirtyRoots.clear(); dirtyStepRoots.clear();
    if (useScoped && scopeRoots.size === 0) return;
    const activeScope = stepScope || scopeRoots;
    if (FEAT.stepUnfold) {
      const workedBtns = queryScoped(activeScope, SEL_BUTTON_WORKED_FOR_COLLAPSIBLE);
      const tailWorked = buildPerPaneTailSet(workedBtns, panes, 2);
      for (let bi = 0; bi < workedBtns.length; bi += 1) {
        const btn = workedBtns[bi], isTail = tailWorked.has(btn), wrap = resolveWorkedStreamHost(btn);
        const panel = resolveWorkedPanel(btn), exp = readAttr(btn, ATTR_ARIA_EXPANDED);
        const cached = !isTail && !pendingProbes.has(btn) ? settledWorkedCache.get(btn) : null;
        const basicHit = Boolean(
          cached && cached.expanded === exp && cached.wrap === wrap && cached.panel === panel &&
            cached.kind === workedKind.get(btn) &&
            hasAttr(btn, ATTR_AG_INLINE_WORKED) &&
            (!wrap || (hasAttr(wrap, ATTR_AG_INLINE_STREAM) && wrap.childElementCount === cached.wrapChildCount)) &&
            (!panel || panel.childElementCount === cached.panelChildCount) &&
            !btn.classList?.contains?.('hidden') &&
            !(cached.turn && activeLastTurns.has(cached.turn)) &&
            !(cached.subConv && readAttr(cached.subConv, ATTR_AGY_SUB_ACTIVE) === '1') &&
            ((exp === 'false' && cached.kind === 'tools') || (exp === 'true' && cached.kind === 'prose'))
        );
        if (basicHit) {
          if (trustDomInvalidator) continue;
          const wrapDescCount = descCountOf(wrap), panelDescCount = descCountOf(panel), panelTextLen = panel ? (panel.textContent || '').length : 0;
          if (
            (!wrap || wrapDescCount === cached.wrapDescCount) &&
            (!panel ||
              (panelDescCount === cached.panelDescCount && panelTextLen === cached.panelTextLen &&
                !findOne(panel, SEL_EPHEMERAL_TOOL_STATUS_AG_ORBIT_DOTS_MAGA_RUNNING_1))) &&
            !findWorkedCollapsibleFiberActive(btn)
          ) { continue; }
        }

        if (wrap) {
          if (!hasAttr(wrap, ATTR_AG_INLINE_STREAM)) { writeAttr(wrap, ATTR_AG_INLINE_STREAM, 'true'); }
          const hasPlanChip = Boolean(findOne(wrap, SEL_BUTTON_STEP_PLAN_CHIP));
          if (hasPlanChip) { if (!hasAttr(wrap, ATTR_AG_HAS_PLAN_CHIP)) writeAttr(wrap, ATTR_AG_HAS_PLAN_CHIP, 'true'); } else if (hasAttr(wrap, ATTR_AG_HAS_PLAN_CHIP)) { dropAttr(wrap, ATTR_AG_HAS_PLAN_CHIP); }
        }
        if (!hasAttr(btn, ATTR_AG_INLINE_WORKED)) { writeAttr(btn, ATTR_AG_INLINE_WORKED, 'true'); }
        if (exp === 'true') { classifyAndReconcileWorkedBtn(btn, panes); } else {
          const kind = workedKind.get(btn);
          if (kind === 'tools' && !userToggled.has(btn) && isWorkedTurnActive(btn, panel, panes)) {
            workedKind.delete(btn);
            settledWorkedCache.delete(btn);
            applyWorkedInlineSummary(btn, '');
            if (wrap && hasAttr(wrap, ATTR_AG_INLINE_KIND)) dropAttr(wrap, ATTR_AG_INLINE_KIND);
            tryToggleWorkedBtn(btn);
          } else if (userToggled.has(btn) || kind === 'tools') {
            if (kind === 'tools') {
              if (wrap && readAttr(wrap, ATTR_AG_INLINE_KIND) !== 'tools') { writeAttr(wrap, ATTR_AG_INLINE_KIND, 'tools'); }
              applyWorkedInlineSummary(btn, workedSummary.get(btn) || '');
            }
          } else if (kind === 'prose') { tryToggleWorkedBtn(btn); } else { probeWorkedBtn(btn, panes); }
        }

        if (!isTail && !pendingProbes.has(btn)) {
          const postExp = readAttr(btn, ATTR_ARIA_EXPANDED), postKind = workedKind.get(btn);
          const postPanel = resolveWorkedPanel(btn);
          if (
            ((postExp === 'false' && postKind === 'tools') || (postExp === 'true' && postKind === 'prose')) &&
            !isWorkedTurnActive(btn, postPanel, panes)
          ) {
            settledWorkedCache.set(btn, {
              wrap, panel: postPanel, turn: btn.closest ? nearest(btn, SEL_AGENT_RESPONSE) : null,
              subConv: btn.closest ? nearest(btn, SEL_SUBAGENT_TAB_CONVERSATION) : null, expanded: postExp,
              kind: postKind, wrapChildCount: wrap ? wrap.childElementCount : 0,
              wrapDescCount: trustDomInvalidator ? 0 : descCountOf(wrap),
              panelChildCount: postPanel ? postPanel.childElementCount : 0,
              panelDescCount: trustDomInvalidator ? 0 : descCountOf(postPanel),
              panelTextLen: trustDomInvalidator ? 0 : (postPanel ? (postPanel.textContent || '').length : 0),
            });
          } else { settledWorkedCache.delete(btn); }
        }
      }
    } else { teardownWorkedInlineState(); }
    if (activeScope) { for (const r of activeScope) reconcileToolGroupButtons(r); } else { reconcileToolGroupButtons(document); }
    if (FEAT.collapseAnim) captureOpenToolPanels(activeScope);
    syncCustomDomFlags({ panes, deferActionCards: true, scopeRoots, stepScope });
    syncRunningToolIndicators(panes, activeScope);
    syncActionCardFlags(panes, lastStepTriggers, scopeRoots);
    syncInlinePillBoundaries(activeScope);
    const onlyActive = Boolean(
      useScoped && activeLastTurns.size > 0 && prevActiveCount === activeLastTurns.size &&
      Array.from(scopeRoots).every((r) => activeLastTurns.has(r) || (r.closest && activeLastTurns.has(nearest(r, SEL_AGENT_RESPONSE))))
    );
    prevActiveCount = activeLastTurns.size;
    syncCodeBlocks(activeLastTurns);
    if (!onlyActive) {
      eosLeakQuarantine.sync({ activeLastTurns });
      evidenceFold.sync({ activeLastTurns, compactMode: !FEAT.stepUnfold });
    }
  }

  function dispose() {
    for (const fn of [() => eosLeakQuarantine.dispose(), () => evidenceFold.dispose(), teardownCodeBlocks]) { try { fn(); } catch {} }
    stopTimers();
    autoCollapsedToolGroupRefs.clear(); dirtyRoots.clear(); dirtyStepRoots.clear(); prevPaneRoots.clear();
    hasSyncedOnce = false; needFullScan = true; prevPanes = null; prevActiveCount = 0; hadBrowserHole = false; paneDirty = true;
    hasToolsRowCache = new WeakMap(); settledTurnActionCache = new WeakMap(); settledWorkedCache = new WeakMap(); stepRowCache = new WeakMap();
    lastStepTriggers = new Set();
    unbindEvent(document, 'click', onDocClick, true);
    restoreInlinePillBoundaries();
    pageElements('.ag-collapse-ghost, .ag-orbit-dots, .ag-elapsed-timer').forEach((el) => el.remove());
    for (const attr of ['data-maga-action-card', 'data-maga-action-card-wrap', 'data-maga-step-trigger', 'data-maga-step-static', ATTR_MAGA_RUNNING, ATTR_MAGA_USER_COLLAPSED]) {
      pageElements(`[${attr}]`).forEach((el) => dropAttr(el, attr));
    }
    teardownWorkedInlineState();
  }

  return {
    sync, syncCustomDomFlags, collectPanes, syncRunningToolIndicators, handleAriaExpandedMutation,
    invalidateCachesForNode, reconcileToolGroupButtons, teardownCodeBlocks, restoreInlinePillBoundaries, dispose,
  };
}
