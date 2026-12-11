/**
 * Conversation step stream unfold, 190ms collapse ghost, live orbiting running timer,
 * CJK inline-pill boundary hygiene, long code block folding & sticky headers, and custom DOM flags.
 */
import { h, svgEl } from '../../../studio/shared/dom-kit.mjs';
import { createEosLeakQuarantine } from './eos-leak-quarantine.mjs';

export function createStepStreamModule(rt) {
  const { FEAT, L, frame, state: rtState, setLeafText, syncAttrTargetSet } = rt;

  const userToggled = new WeakSet();
  const autoExpandBurst = new WeakMap();
  const workedKind = new WeakMap();
  const workedSummary = new WeakMap();
  const pendingProbes = new WeakSet();
  const openSnapshots = new WeakMap();
  const runningTimers = new WeakMap();
  const activeTimerEntries = new Map();
  const userToolGroupPref = new WeakMap();
  const autoCollapseToolBurst = new WeakMap();
  const programmaticToolCollapse = new WeakSet();
  const autoCollapsedToolGroups = new WeakSet();
  const autoCollapsedToolGroupRefs = new Set();
  const seenRunningToolGroups = new WeakSet();
  let stepRowCache = new WeakMap();
  let hasToolsRowCache = new WeakMap();
  let settledTurnActionCache = new WeakMap();
  let settledWorkedCache = new WeakMap();
  let timerIntervalId = null;

  function invalidateTurnCachesForNode(node) {
    if (!node || !node.closest) return;
    const turn = node.closest('[data-testid="agent-response"]');
    if (turn) settledTurnActionCache.delete(turn);
    const stepRows = node.closest('[data-step-rows="true"]');
    if (stepRows) hasToolsRowCache.delete(stepRows);
  }

  function isCollapseToolDetailsEnabled() {
    const docRoot = typeof document !== 'undefined' ? document.documentElement : null;
    if (docRoot && docRoot.getAttribute && docRoot.getAttribute('data-agy-collapse-tool-details') === '0') {
      return false;
    }
    if (typeof window !== 'undefined' && window.__agyStudioPrefs && typeof window.__agyStudioPrefs.get === 'function') {
      try {
        if (window.__agyStudioPrefs.get()?.collapseToolDetails === false) return false;
      } catch {}
    }
    return true;
  }

  function isQuarantineEosLeaksEnabled() {
    const docRoot = typeof document !== 'undefined' ? document.documentElement : null;
    if (docRoot && docRoot.getAttribute && docRoot.getAttribute('data-agy-quarantine-eos-leaks') === '0') {
      return false;
    }
    if (typeof window !== 'undefined' && window.__agyStudioPrefs && typeof window.__agyStudioPrefs.get === 'function') {
      try {
        if (window.__agyStudioPrefs.get()?.quarantineEosLeaks === false) return false;
      } catch {}
    }
    return true;
  }

  const eosLeakQuarantine = createEosLeakQuarantine({
    isEnabled: isQuarantineEosLeaksEnabled,
    L,
  });

  function findToolGroupFiberSteps(btn) {
    if (!btn) return null;
    try {
      const fk = Object.keys(btn).find((k) => k.startsWith('__reactFiber$'));
      let f = fk ? btn[fk] : null;
      for (let i = 0; i < 8 && f; i += 1, f = f.return) {
        const steps = f.memoizedProps?.steps;
        if (Array.isArray(steps)) return steps;
      }
    } catch {}
    return null;
  }

  const ACTIVE_STEP_STATUS_STR = new Set([
    'PENDING',
    'RUNNING',
    'GENERATING',
    'QUEUED',
    'CORTEX_STEP_STATUS_PENDING',
    'CORTEX_STEP_STATUS_RUNNING',
    'CORTEX_STEP_STATUS_GENERATING',
    'CORTEX_STEP_STATUS_QUEUED',
  ]);

  function toolGroupHasActiveRunningStep(btn) {
    const steps = findToolGroupFiberSteps(btn);
    if (steps) {
      for (const s of steps) {
        if (!s) continue;
        const st = s.status;
        if (st === 1 || st === 2 || st === 8 || ACTIVE_STEP_STATUS_STR.has(st)) {
          return true;
        }
      }
    }
    const panel = btn?.nextElementSibling;
    if (panel && (!panel.classList || !panel.classList.contains('ag-collapse-ghost')) && panel.querySelector) {
      if (panel.querySelector('[data-testid="ephemeral-tool-status"], .ag-orbit-dots, [data-maga-running="1"]')) {
        return true;
      }
    }
    return false;
  }

  function toolGroupHasWaitingStep(btn) {
    if (!btn) return false;
    const steps = findToolGroupFiberSteps(btn);
    const foundFiberSteps = Boolean(steps);
    if (steps) {
      for (const s of steps) {
        if (!s) continue;
        const st = s.status;
        if (
          st === 9 ||
          st === 'WAITING' ||
          st === 'CORTEX_STEP_STATUS_WAITING' ||
          (Boolean(s.requestedInteraction) && (st == null || st === 1 || st === 2 || st === 8))
        ) {
          return true;
        }
      }
    }
    const panel = btn.nextElementSibling;
    if (panel && (!panel.classList || !panel.classList.contains('ag-collapse-ghost')) && panel.querySelector) {
      if (
        panel.querySelector(
          'button[data-testid*="accept"], button[data-testid*="allow"], button[data-testid*="approve"], button[data-testid*="reject"], button[data-testid*="deny"], button[data-testid*="confirm"], button[data-testid*="submit"], [role="radiogroup"]'
        )
      ) {
        return true;
      }
      if (!foundFiberSteps && panel.querySelector('textarea, input:not([type="hidden"]):not([type="checkbox"])')) {
        return true;
      }
    }
    return false;
  }

  function isToolGroupManuallyCollapsed(btn) {
    return userToolGroupPref.get(btn) === 'closed' || btn?.getAttribute?.('data-maga-user-collapsed') === '1';
  }

  function tryAutoCollapseToolGroup(btn) {
    if (rtState.disposed || !isCollapseToolDetailsEnabled() || !btn || !btn.isConnected) return false;
    if (btn.getAttribute('aria-expanded') !== 'true') return false;
    if (userToolGroupPref.get(btn) === 'open') return false;
    if (toolGroupHasWaitingStep(btn)) return false;
    if (toolGroupHasActiveRunningStep(btn)) {
      seenRunningToolGroups.add(btn);
      return false;
    }
    if (seenRunningToolGroups.has(btn)) {
      seenRunningToolGroups.delete(btn);
    }
    const now = Date.now();
    const prev = autoCollapseToolBurst.get(btn);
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
    if (root.matches && root.matches('button[data-testid="tool-group-collapsible"]')) {
      const exp = root.getAttribute('aria-expanded');
      if (exp === 'true') {
        tryAutoCollapseToolGroup(root);
      } else if (
        exp === 'false' &&
        autoCollapsedToolGroups.has(root) &&
        !isToolGroupManuallyCollapsed(root) &&
        toolGroupHasWaitingStep(root)
      ) {
        autoCollapsedToolGroups.delete(root);
        autoCollapsedToolGroupRefs.delete(root);
        root.click();
      }
    }
    if (!root.querySelectorAll) return;
    const openBtns = root.querySelectorAll('button[data-testid="tool-group-collapsible"][aria-expanded="true"]');
    for (const btn of openBtns) {
      tryAutoCollapseToolGroup(btn);
    }
    for (const btn of Array.from(autoCollapsedToolGroupRefs)) {
      if (!btn || !btn.isConnected) {
        autoCollapsedToolGroupRefs.delete(btn);
        continue;
      }
      if (root !== document && typeof root.contains === 'function' && !root.contains(btn)) continue;
      if (btn.getAttribute('aria-expanded') !== 'false') {
        autoCollapsedToolGroupRefs.delete(btn);
        continue;
      }
      if (autoCollapsedToolGroups.has(btn) && !isToolGroupManuallyCollapsed(btn) && toolGroupHasWaitingStep(btn)) {
        autoCollapsedToolGroups.delete(btn);
        autoCollapsedToolGroupRefs.delete(btn);
        btn.click();
      }
    }
  }

  function resolveWorkedStreamHost(btn) {
    if (!btn || !btn.parentElement) return null;
    const p = btn.parentElement;
    if (p.nextElementSibling && !p.classList.contains('flex')) return p;
    if (p.parentElement && p.parentElement.tagName === 'DIV' && p.nextElementSibling) {
      return p.parentElement;
    }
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
    if (el.getAttribute && el.getAttribute('role') === 'button') {
      const titleRoot = el.querySelector(':scope > div:first-of-type') || el;
      const chunks = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
          if (t) chunks.push(t);
          return;
        }
        if (node.nodeType === 1 && String(node.tagName || '').toLowerCase() !== 'svg') {
          for (let ch = node.firstChild; ch; ch = ch.nextSibling) walk(ch);
        }
      };
      walk(titleRoot);
      const joined = chunks.join(' ').replace(/\s+/g, ' ').trim();
      if (joined) return joined;
    }
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function panelHasIntermediateProse(panel) {
    if (!panel || !panel.querySelectorAll) return false;
    const nodes = panel.querySelectorAll(
      '[data-testid="planner-response-text"], [data-markdown-root], .select-text, .prose, .markdown'
    );
    for (const el of nodes) {
      if (!(el.textContent || '').trim()) continue;
      const btnAncestor = el.closest('button, [role="button"]');
      if (btnAncestor && panel.contains(btnAncestor)) continue;
      const sys = el.closest('[data-testid="system-message-row"]');
      if (sys && panel.contains(sys)) continue;
      const thinkPanel = el.closest('[data-testid="thinking-collapsible-trigger"] + div');
      if (thinkPanel && panel.contains(thinkPanel)) continue;
      const toolPanel = el.closest('[data-testid="tool-group-collapsible"] + div');
      if (toolPanel && panel.contains(toolPanel)) continue;
      const stepPanel = el.closest(
        '[data-maga-step-trigger="1"] + div, [data-step-rows="true"] > [data-step-index] > div > div > div[role="button"][aria-expanded] + div'
      );
      if (stepPanel && panel.contains(stepPanel)) continue;
      return true;
    }
    return false;
  }

  function extractWorkedToolsSummary(panel) {
    if (!panel || !panel.querySelectorAll) return '';
    let els = Array.from(
      panel.querySelectorAll(`[data-testid="tool-group-collapsible"], ${STANDALONE_STEP_TRIGGER_SEL}`)
    ).filter((el) => {
      const toolPanel = el.closest('[data-testid="tool-group-collapsible"] + div');
      return !(toolPanel && panel.contains(toolPanel));
    });
    if (!els.length) {
      els = Array.from(panel.querySelectorAll('[data-testid="system-message-row"] button'));
    }
    const seen = new Set();
    const parts = [];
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
    let span = btn.querySelector(':scope > .ag-worked-inline-summary');
    const clean = String(summaryText || '').trim();
    if (!clean) {
      if (btn.hasAttribute('data-ag-has-summary')) btn.removeAttribute('data-ag-has-summary');
      if (span) span.remove();
      return;
    }
    const nativeSpan = Array.from(btn.children || []).find(
      (ch) => ch.tagName === 'SPAN' && !ch.classList.contains('ag-worked-inline-summary')
    );
    const nativeText = nativeSpan
      ? nativeSpan.textContent || ''
      : Array.from(btn.childNodes || [])
          .filter((n) => n !== span && !(n.classList && n.classList.contains('ag-worked-inline-summary')))
          .map((n) => n.textContent || '')
          .join(' ');
    const durMatch = nativeText.match(/\b(\d+[hms](?:\s+\d+s)?)\b/);
    const duration = durMatch ? durMatch[1] : '';
    const finalSummary = duration ? `${clean} · ${duration}` : clean;
    if (btn.getAttribute('data-ag-has-summary') !== '1') {
      btn.setAttribute('data-ag-has-summary', '1');
    }
    if (!span) {
      span = document.createElement('span');
      span.className = 'ag-worked-inline-summary';
      if (typeof rt.markOwn === 'function') rt.markOwn(span);
      else span.setAttribute('data-maga-own', '1');
      const chevron = btn.querySelector(':scope > svg:last-of-type');
      if (chevron) btn.insertBefore(span, chevron);
      else btn.appendChild(span);
    }
    setLeafText(span, finalSummary);
  }

  function findWorkedCollapsibleFiberActive(btn) {
    if (!btn) return false;
    try {
      const fk = Object.keys(btn).find((k) => k.startsWith('__reactFiber$'));
      let f = fk ? btn[fk] : null;
      for (let i = 0; i < 6 && f; i += 1, f = f.return) {
        const p = f.memoizedProps;
        if (p && (p.isActive === true || p.triggerVisible === false)) return true;
      }
    } catch {}
    return false;
  }

  function isWorkedTurnActive(btn, panel, panesArg) {
    if (btn && (btn.classList?.contains?.('hidden') || findWorkedCollapsibleFiberActive(btn))) {
      return true;
    }
    if (panel && panel.querySelector && panel.querySelector('[data-testid="ephemeral-tool-status"], .ag-orbit-dots, [data-maga-running="1"]')) {
      return true;
    }
    const subConv = btn && btn.closest ? btn.closest('[data-testid="subagent-tab-conversation"]') : null;
    if (subConv && subConv.getAttribute('data-agy-sub-active') === '1') {
      const subWorked = subConv.querySelectorAll('button[data-testid="worked-for-collapsible"]');
      if (subWorked.length > 0 && subWorked[subWorked.length - 1] === btn) {
        return true;
      }
    }
    const resp = btn && btn.closest ? btn.closest('[data-testid="agent-response"]') : null;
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
    const now = Date.now();
    const prev = autoExpandBurst.get(btn);
    const count = prev && now - prev.lastTs < 1500 ? prev.count : 0;
    if (count >= 6) return false;
    autoExpandBurst.set(btn, { count: count + 1, lastTs: now });
    btn.click();
    return true;
  }

  function classifyAndReconcileWorkedBtn(btn, panesArg) {
    if (rtState.disposed || !FEAT.stepUnfold || !btn || !btn.isConnected) return;
    if (btn.getAttribute('aria-expanded') !== 'true') return;
    const wrap = resolveWorkedStreamHost(btn);
    const panel = resolveWorkedPanel(btn);
    if (panelHasIntermediateProse(panel)) {
      workedKind.set(btn, 'prose');
      if (wrap && wrap.getAttribute('data-ag-inline-kind') !== 'prose') {
        wrap.setAttribute('data-ag-inline-kind', 'prose');
      }
      applyWorkedInlineSummary(btn, '');
      return;
    }
    if (isWorkedTurnActive(btn, panel, panesArg)) {
      workedKind.delete(btn);
      applyWorkedInlineSummary(btn, '');
      if (wrap && wrap.hasAttribute('data-ag-inline-kind')) wrap.removeAttribute('data-ag-inline-kind');
      return;
    }
    const summary = extractWorkedToolsSummary(panel);
    if (summary) workedSummary.set(btn, summary);
    const finalSummary = workedSummary.get(btn) || '';
    applyWorkedInlineSummary(btn, finalSummary);
    workedKind.set(btn, 'tools');
    if (wrap && wrap.getAttribute('data-ag-inline-kind') !== 'tools') {
      wrap.setAttribute('data-ag-inline-kind', 'tools');
    }
    if (!userToggled.has(btn)) {
      tryToggleWorkedBtn(btn);
    }
  }

  const PAST_LABEL_RE =
    /^(?:Explored|Ran\b|Edited\b|Done\b|Read\b|Searched|Listed|Viewed|Checked|Found\b|Created|Updated|Deleted|Wrote\b|Written|Built\b|Tested|Installed|Fetched|Analyzed|Reviewed|Thought\b|Worked\b|Completed|Finished|Failed|Stopped|Cancelled|Canceled|Rejected|Interrupted|Skipped|已探索|已运行|已编辑|已完成|已读取|已搜索|已查看|已检查|已创建|已更新|已删除|已写入|已构建|已测试|已失败|已取消|已拒绝|已中断|完成了|思考了)/i;

  const isTrustedClick = typeof rt.isTrustedClick === 'function' ? rt.isTrustedClick : (e) => Boolean(e && e.isTrusted);
  const onDocClick = (e) => {
    if (!isTrustedClick(e)) return;
    const btn = e.target && e.target.closest && e.target.closest('button[data-testid="worked-for-collapsible"]');
    if (btn) {
      userToggled.add(btn);
      settledWorkedCache.delete(btn);
      invalidateTurnCachesForNode(btn);
    }
    const toolBtn = e.target && e.target.closest && e.target.closest('button[data-testid="tool-group-collapsible"]');
    if (toolBtn) {
      programmaticToolCollapse.delete(toolBtn);
      autoCollapsedToolGroups.delete(toolBtn);
      autoCollapsedToolGroupRefs.delete(toolBtn);
      const nextPref = toolBtn.getAttribute('aria-expanded') === 'true' ? 'closed' : 'open';
      userToolGroupPref.set(toolBtn, nextPref);
      if (nextPref === 'closed') toolBtn.setAttribute('data-maga-user-collapsed', '1');
      else toolBtn.removeAttribute('data-maga-user-collapsed');
      invalidateTurnCachesForNode(toolBtn);
    } else if (e.target && e.target.closest) {
      invalidateTurnCachesForNode(e.target);
    }
  };
  document.addEventListener('click', onDocClick, true);

  function captureOpenToolPanels() {
    /* Keep a reference to the live panel node (no innerHTML serialisation per frame).
       It is cloned only at the moment React collapses it. */
    const openBtns = document.querySelectorAll('button[data-testid="tool-group-collapsible"][aria-expanded="true"]');
    for (const btn of openBtns) {
      const panel = btn.nextElementSibling;
      if (!panel || panel.classList.contains('ag-collapse-ghost')) continue;
      const snap = openSnapshots.get(btn);
      if (!snap || snap.panel !== panel) openSnapshots.set(btn, { panel });
    }
  }

  function animateCollapseIfNeeded(btn) {
    const snap = openSnapshots.get(btn);
    if (!snap) return;
    openSnapshots.delete(btn);
    if (btn.getAttribute('aria-expanded') !== 'false') return;
    const parent = btn.parentElement;
    if (!parent || parent.querySelector(':scope > .ag-collapse-ghost')) return;
    const src = snap.panel;
    if (!src || !src.firstChild) return;

    const ghost = document.createElement('div');
    ghost.className = `${src.className} ag-collapse-ghost`;
    ghost.setAttribute('aria-hidden', 'true');
    for (const n of Array.from(src.childNodes)) ghost.appendChild(n.cloneNode(true));
    ghost.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
    ghost.style.opacity = '1';
    ghost.style.transform = 'translateY(0)';
    btn.insertAdjacentElement('afterend', ghost);

    const rectH = ghost.getBoundingClientRect ? ghost.getBoundingClientRect().height : 0;
    const height = Math.min(Math.ceil(rectH || ghost.scrollHeight || 0), 360);
    if (height <= 8) {
      ghost.remove();
      return;
    }
    ghost.style.maxHeight = `${height}px`;
    /* Commit starting box in the same frame so collapse begins immediately with zero 2-frame stall */
    void ghost.offsetHeight;
    ghost.classList.add('is-collapsing');

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      ghost.removeEventListener('transitionend', onEnd);
      if (ghost.parentNode) ghost.remove();
    };
    const onEnd = (ev) => {
      if (ev && ev.target === ghost && ev.propertyName === 'max-height') cleanup();
    };
    ghost.addEventListener('transitionend', onEnd);
    setTimeout(cleanup, 220); /* intentionally untracked: must also run after dispose */
  }

  /* One pane = one composer input box + its conversation. Computed once per sync (panes are few). */
  const INPUT_BOX_SEL = '[id="antigravity.agentSidePanelInputBox"], [data-testid="subagent-tab-composer"]';
  function collectPanes() {
    const panes = [];
    for (const inputBox of document.querySelectorAll(INPUT_BOX_SEL)) {
      let cur = inputBox.parentElement;
      for (let i = 0; i < 16 && cur; i++, cur = cur.parentElement) {
        if (cur.querySelector('[data-testid="agent-response"], [data-testid="subagent-tab-conversation"]')) {
          if (cur.querySelectorAll(INPUT_BOX_SEL).length === 1) {
            const turns = cur.querySelectorAll('[data-testid="agent-response"]');
            const lastTurn = turns.length ? turns[turns.length - 1] : null;
            const hasCancel = Boolean(cur.querySelector('button[data-testid="input-cancel-button"]'));
            const isGenerating = hasCancel || (lastTurn ? turnHasWorkingHeading(lastTurn) : false);
            panes.push({ root: cur, inputBox, lastTurn, isGenerating });
          }
          break;
        }
      }
    }
    return panes;
  }

  function paneFor(el, panes) {
    for (const p of panes) if (p.root.contains(el)) return p;
    return null;
  }

  const AGENT_WORKING_H6_RE = /^(?:Agent\s+working|Agent\s*正在执行|Agent\s*正在工作|正在工作)$/i;
  function turnHasWorkingHeading(lastTurn) {
    if (!lastTurn) return false;
    const h6 = lastTurn.querySelector(':scope > h6.sr-only, :scope > h6');
    if (!h6) return false;
    const origMap = window.__ag_orig_text_map;
    const raw =
      (origMap && h6.firstChild && origMap.get(h6.firstChild) && origMap.get(h6.firstChild).origRaw) ||
      h6.textContent ||
      '';
    return AGENT_WORKING_H6_RE.test(raw.trim());
  }

  function paneHasWorkingHeading(root) {
    if (!root || !root.querySelectorAll) return false;
    const turns = root.querySelectorAll('[data-testid="agent-response"]');
    if (!turns.length) return false;
    return turnHasWorkingHeading(turns[turns.length - 1]);
  }

  function isActivelyRunningRow(el, isLastCandidate, turnGenerating) {
    if (!turnGenerating || !isLastCandidate) return false;
    if (el.getAttribute('data-testid') === 'ephemeral-tool-status') return true;
    const span = el.querySelector(':scope > span[title], :scope > span[data-ag-orig-title]');
    const raw =
      (span && (span.getAttribute('data-ag-orig-title') || span.getAttribute('title'))) ||
      el.getAttribute('data-ag-orig-aria-label') ||
      el.getAttribute('aria-label') ||
      readStepRowText(el);
    return !PAST_LABEL_RE.test(raw.trim());
  }

  function syncRunningToolIndicators(panesArg) {
    if (rtState.disposed) return;
    const candidates = FEAT.runningTimer
      ? Array.from(
          document.querySelectorAll(
            `button[data-testid="tool-group-collapsible"], [data-testid="ephemeral-tool-status"], ${STANDALONE_STEP_TRIGGER_SEL}`
          )
        ).filter((el) => !el.closest('[data-testid="tool-group-collapsible"] + div'))
      : [];
    const panes = panesArg || collectPanes();
    const globalGenerating =
      panes.some((p) => p.isGenerating) ||
      (panes.length === 0 && Boolean(document.querySelector('button[data-testid="input-cancel-button"]')));

    /* "last row" and "generating" are evaluated per pane, so a busy pane never lights up another one */
    const lastInPane = new Map();
    const paneOfEl = new Map();
    for (const el of candidates) {
      const pane = paneFor(el, panes);
      paneOfEl.set(el, pane);
      lastInPane.set(pane, el);
    }
    const paneGenerating = (pane) => (pane ? Boolean(pane.isGenerating) : panes.length === 0 && globalGenerating);

    let activeCount = 0;
    const now = Date.now();
    for (const el of candidates) {
      const pane = paneOfEl.get(el);
      const isRunning = isActivelyRunningRow(el, lastInPane.get(pane) === el, paneGenerating(pane));
      const hasNativeElapsed = Boolean(el.querySelector('[data-testid="tool-group-elapsed"]'));
      if (hasNativeElapsed) {
        if (el.getAttribute('data-maga-native-elapsed') !== '1') el.setAttribute('data-maga-native-elapsed', '1');
      } else if (el.hasAttribute('data-maga-native-elapsed')) {
        el.removeAttribute('data-maga-native-elapsed');
      }
      let orbit = el.querySelector(':scope > .ag-orbit-dots');
      let timerEl = el.querySelector(':scope > .ag-elapsed-timer');

      if (isRunning) {
        if (el.getAttribute('data-maga-running') !== '1') el.setAttribute('data-maga-running', '1');
        activeCount += 1;
        let startTs = runningTimers.get(el);
        if (!startTs) {
          startTs = now;
          runningTimers.set(el, startTs);
        }
        if (!orbit) {
          orbit = h('span', { className: 'ag-orbit-dots', 'aria-hidden': 'true' }, h('i'), h('i'));
          el.insertBefore(orbit, el.firstChild);
        }
        if (hasNativeElapsed) {
          if (timerEl) timerEl.remove();
        } else {
          const secs = Math.max(1, Math.floor((now - startTs) / 1000));
          if (!timerEl) {
            timerEl = document.createElement('span');
            timerEl.className = 'ag-elapsed-timer';
            const chevron = el.querySelector(':scope > svg');
            const trailingWrap =
              !chevron && el.tagName !== 'BUTTON' && el.lastElementChild && el.lastElementChild.tagName === 'DIV'
                ? el.lastElementChild
                : null;
            if (chevron) {
              el.insertBefore(timerEl, chevron);
            } else if (trailingWrap && trailingWrap.querySelector('svg')) {
              el.insertBefore(timerEl, trailingWrap);
            } else {
              el.appendChild(timerEl);
            }
          }
          const txt = `${secs}s`;
          setLeafText(timerEl, txt);
          activeTimerEntries.set(el, timerEl);
        }
      } else {
        if (el.hasAttribute('data-maga-running')) el.removeAttribute('data-maga-running');
        if (orbit) orbit.remove();
        if (timerEl) timerEl.remove();
        runningTimers.delete(el);
        activeTimerEntries.delete(el);
      }
    }
    /* stale indicators on rows that are no longer candidates */
    if (!FEAT.runningTimer) {
      document.querySelectorAll('.ag-orbit-dots, .ag-elapsed-timer').forEach((n) => n.remove());
      document.querySelectorAll('[data-maga-running]').forEach((el) => el.removeAttribute('data-maga-running'));
      activeTimerEntries.clear();
    } else {
      for (const trackedEl of activeTimerEntries.keys()) {
        if (!trackedEl.isConnected || !runningTimers.has(trackedEl)) {
          activeTimerEntries.delete(trackedEl);
        }
      }
    }

    const keepPolling = activeTimerEntries.size > 0;
    if (keepPolling && !timerIntervalId) {
      timerIntervalId = setInterval(() => {
        if (rtState.disposed || document.hidden) return;
        const tickNow = Date.now();
        for (const [trackedEl, tEl] of activeTimerEntries.entries()) {
          const startTs = runningTimers.get(trackedEl);
          if (!trackedEl.isConnected || !tEl.isConnected || !startTs) {
            activeTimerEntries.delete(trackedEl);
            continue;
          }
          const secs = Math.max(1, Math.floor((tickNow - startTs) / 1000));
          setLeafText(tEl, `${secs}s`);
        }
        if (activeTimerEntries.size === 0 && timerIntervalId) {
          clearInterval(timerIntervalId);
          timerIntervalId = null;
        }
      }, 500);
    } else if (!keepPolling && timerIntervalId) {
      clearInterval(timerIntervalId);
      timerIntervalId = null;
    }
  }

  /* Inline code & file-mention pill CJK boundary hygiene:
   * 1. Strips redundant ASCII spaces (`" "`) between boxed pills (`:not(pre) > code`, `bdi.context-scope-mention`)
   *    and adjacent CJK characters / fullwidth punctuation so pills don't push `，。；：（）` away with double gaps.
   * 2. Attaches U+2060 WORD JOINER between atomic inline pills (`inline-flex` file mentions) and adjacent CJK
   *    closing/middle punctuation (`、，。！？；：）》」』】`) or opening brackets (`（《「『【`) so punctuation never wraps to line start.
   * Mutates `Text.nodeValue` only (zero childList mutations, zero React Fiber interference) and restores on `dispose()`. */
  const pillSiblingEdits = new WeakMap();
  const pillBoundaryState = new WeakMap();
  const WORD_JOINER = '\u2060';
  const CJK_OR_FULL_PUNCT_END_SPACE_RE = /([\u4e00-\u9fff\u3000-\u303f\uff01-\uff60“‘])([ \t]+)$/;
  const CJK_OR_FULL_PUNCT_LEAD_SPACE_RE = /^([ \t]+)([\u4e00-\u9fff\u3000-\u303f\uff01-\uff60”’])/;
  const CJK_OPEN_PUNCT_END_RE = /[（《「『【〈“‘]$/;
  const CJK_CLOSE_OR_MID_PUNCT_START_RE = /^[、，。！？；：）》」』】〉”’—…]/;

  function syncInlinePillBoundaries() {
    if (rtState.disposed) return;
    const pills = document.querySelectorAll(
      ':is([data-testid="planner-response-text"], [data-markdown-root], .select-text, .prose) :is(:not(pre) > code, bdi.context-scope-mention)'
    );
    for (const pill of pills) {
      const prev = pill.previousSibling;
      const fol = pill.nextSibling;
      const prevCur = prev && prev.nodeType === 3 ? prev.nodeValue || '' : null;
      const folCur = fol && fol.nodeType === 3 ? fol.nodeValue || '' : null;
      const cached = pillBoundaryState.get(pill);
      if (cached && cached.prev === prev && cached.prevTxt === prevCur && cached.fol === fol && cached.folTxt === folCur) {
        continue;
      }

      if (pill.closest('[contenteditable="true"], [data-lexical-editor="true"], pre, ul.contains-task-list')) {
        pillBoundaryState.set(pill, { prev, prevTxt: prevCur, fol, folTxt: folCur });
        continue;
      }

      let nextPrevTxt = prevCur;
      if (prev && prev.nodeType === 3) {
        const cur = prevCur || '';
        const spaceMatch = cur.match(CJK_OR_FULL_PUNCT_END_SPACE_RE);
        let next = spaceMatch ? cur.slice(0, cur.length - spaceMatch[2].length) : cur;
        let addedTrailWj = false;
        if (CJK_OPEN_PUNCT_END_RE.test(next) && !next.endsWith(WORD_JOINER)) {
          next += WORD_JOINER;
          addedTrailWj = true;
        }
        if (next !== cur) {
          const rec = pillSiblingEdits.get(prev) || {};
          if (spaceMatch && !rec.strippedTrailSpace) rec.strippedTrailSpace = spaceMatch[2];
          if (addedTrailWj) rec.addedTrailWj = true;
          pillSiblingEdits.set(prev, rec);
          prev.nodeValue = next;
        }
        nextPrevTxt = next;
      }

      let nextFolTxt = folCur;
      if (fol && fol.nodeType === 3) {
        const cur = folCur || '';
        const hadWj = cur.startsWith(WORD_JOINER);
        const withoutWj = hadWj ? cur.slice(1) : cur;
        const spaceMatch = withoutWj.match(CJK_OR_FULL_PUNCT_LEAD_SPACE_RE);
        let next = spaceMatch ? withoutWj.slice(spaceMatch[1].length) : withoutWj;
        let addedLeadWj = false;
        if (CJK_CLOSE_OR_MID_PUNCT_START_RE.test(next)) {
          next = WORD_JOINER + next;
          addedLeadWj = true;
        }
        if (next !== cur) {
          const rec = pillSiblingEdits.get(fol) || {};
          if (spaceMatch && !rec.strippedLeadSpace) rec.strippedLeadSpace = spaceMatch[1];
          if (addedLeadWj) rec.addedLeadWj = true;
          pillSiblingEdits.set(fol, rec);
          fol.nodeValue = next;
        }
        nextFolTxt = next;
      }

      pillBoundaryState.set(pill, { prev, prevTxt: nextPrevTxt, fol, folTxt: nextFolTxt });
    }
  }

  function restoreInlinePillBoundaries() {
    const pills = document.querySelectorAll(':not(pre) > code, bdi.context-scope-mention');
    for (const pill of pills) {
      pillBoundaryState.delete(pill);
      for (const node of [pill.previousSibling, pill.nextSibling]) {
        if (!node || node.nodeType !== 3 || !pillSiblingEdits.has(node)) continue;
        const rec = pillSiblingEdits.get(node);
        let val = node.nodeValue || '';
        if (rec.addedLeadWj && val.startsWith(WORD_JOINER)) val = val.slice(1);
        if (rec.strippedLeadSpace && !val.startsWith(rec.strippedLeadSpace)) val = rec.strippedLeadSpace + val;
        if (rec.addedTrailWj && val.endsWith(WORD_JOINER)) val = val.slice(0, -1);
        if (rec.strippedTrailSpace && !val.endsWith(rec.strippedTrailSpace)) val = val + rec.strippedTrailSpace;
        node.nodeValue = val;
        pillSiblingEdits.delete(node);
      }
    }
  }

  /* ==========================================================================
   * 4b. Long Code Block Folding & Sticky Header (claudeUxCodeFold)
   *     - Sticks native code block headers while scrolling long responses
   *     - Collapses blocks with >= 40 lines to a preview by default, remembering
   *       user expand/collapse choices across React virtualized remounts
   * ========================================================================== */
  const CODE_FOLD_MIN_LINES = 40;
  const CODE_FOLD_KEYS_MAX = 300;
  const codeFoldUserState = new Map();
  const codeBlockMetricCache = new WeakMap();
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

  function hashTextFnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  function getCodeBlockMetrics(header, codeEl) {
    if (!codeEl) return { lines: 0, key: '' };
    const langEl = header && header.firstElementChild;
    const lang = langEl && langEl.textContent ? langEl.textContent.trim() : '';
    const childCount = codeEl.childNodes ? codeEl.childNodes.length : 0;
    const firstNode = codeEl.firstChild;
    const lastNode = codeEl.lastChild;
    const cached = codeBlockMetricCache.get(codeEl);
    if (
      cached &&
      cached.lang === lang &&
      cached.childCount === childCount &&
      cached.firstNode === firstNode &&
      cached.lastNode === lastNode &&
      (childCount > 1 || (firstNode && firstNode.nodeValue === cached.singleText))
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
      singleText: childCount <= 1 && firstNode ? firstNode.nodeValue : undefined,
      lines,
      key
    };
    codeBlockMetricCache.set(codeEl, next);
    return next;
  }

  function codeBlockKey(header, codeEl) {
    return getCodeBlockMetrics(header, codeEl).key;
  }

  function rememberCodeFoldState(key, stateVal) {
    if (codeFoldUserState.has(key)) codeFoldUserState.delete(key);
    codeFoldUserState.set(key, stateVal);
    if (codeFoldUserState.size > CODE_FOLD_KEYS_MAX) {
      codeFoldUserState.delete(codeFoldUserState.keys().next().value);
    }
  }

  function findCodeBlockScrollContainer(el) {
    let cur = el ? el.parentElement : null;
    for (let i = 0; i < 25 && cur && cur !== document.documentElement; i++, cur = cur.parentElement) {
      if (typeof getComputedStyle === 'function') {
        const ov = getComputedStyle(cur).overflowY;
        if (ov === 'auto' || ov === 'scroll') return cur;
      }
    }
    return null;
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
    const key = codeBlockKey(header, codeEl);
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

  function teardownCodeBlocks() {
    document.querySelectorAll('[data-ag-code-wrap]').forEach((wrap) => {
      wrap.removeAttribute('data-ag-code-wrap');
      wrap.removeAttribute('data-ag-code-long');
      wrap.removeAttribute('data-ag-code-collapsed');
    });
    document.querySelectorAll('.ag-code-fold-toggle, .ag-code-fold-bar').forEach((el) => el.remove());
  }

  function syncCustomDomFlags({ composerOnly = false } = {}) {
    const editorWraps = new Set();
    document.querySelectorAll('#antigravity\\.agentSidePanelInputBox [data-lexical-editor="true"]').forEach((ed) => {
      if (ed.parentElement && ed.parentElement.tagName === 'DIV') editorWraps.add(ed.parentElement);
    });
    syncAttrTargetSet('data-maga-editor-wrap', editorWraps);
    if (composerOnly) return;

    const qIcons = new Set();
    document.querySelectorAll('.rounded-xl.border > div.border-b > svg > path[d^="M477.92-295.77"]').forEach((p) => {
      if (p.parentElement) qIcons.add(p.parentElement);
    });
    syncAttrTargetSet('data-maga-q-icon', qIcons);

    const stepTriggers = new Set();
    const stepStatics = new Set();
    const STEP_EXCLUDE_ANCESTOR_SEL =
      '[data-markdown-root], [data-testid="planner-response-text"], [data-testid="changed-files-card"], [data-testid="system-message-row"], [data-testid="tool-group-collapsible"] + div, .context-scope-mention, [data-maga-own]';
    const stepNodes = document.querySelectorAll('[data-step-rows="true"] > [data-step-index]');
    const tailStart = Math.max(0, stepNodes.length - 4);
    for (let i = 0; i < stepNodes.length; i += 1) {
      const stepEl = stepNodes[i];
      const childCount = stepEl.childElementCount;
      const firstChild = stepEl.firstElementChild;
      const isTail = i >= tailStart;
      const cached = !isTail ? stepRowCache.get(stepEl) : null;
      if (cached && cached.childCount === childCount && cached.firstChild === firstChild) {
        if (cached.kind === 'prose' && cached.node?.isConnected && stepEl.contains(cached.node)) {
          continue;
        }
        if (
          cached.kind === 'trigger' &&
          cached.node?.isConnected &&
          stepEl.contains(cached.node) &&
          !cached.node.hasAttribute('data-maga-own')
        ) {
          stepTriggers.add(cached.node);
          continue;
        }
        if (cached.kind === 'button' && cached.node?.isConnected && stepEl.contains(cached.node)) {
          continue;
        }
        if (cached.kind === 'none') {
          continue;
        }
      }

      const proseMarker = stepEl.querySelector(
        '[data-testid="planner-response-text"], [data-markdown-root], [data-testid="changed-files-card"], [data-testid="system-message-row"]'
      );
      if (proseMarker) {
        stepRowCache.set(stepEl, { kind: 'prose', node: proseMarker, childCount, firstChild });
        continue;
      }
      let matchedTrigger = null;
      const roleBtns = stepEl.querySelectorAll('div[role="button"][aria-expanded]');
      for (const el of roleBtns) {
        if (el.hasAttribute('data-maga-own')) continue;
        if (el.matches('[role="combobox"], [aria-haspopup]')) continue;
        if (el.closest(STEP_EXCLUDE_ANCESTOR_SEL)) continue;
        if (el.querySelector('pre, table')) continue;
        const p = el.parentElement;
        if (!p || p.tagName !== 'DIV' || p.firstElementChild !== el) continue;
        const nestedExpandedPanel = el.closest('[role="button"][aria-expanded] + div');
        if (nestedExpandedPanel && stepEl.contains(nestedExpandedPanel)) continue;
        stepTriggers.add(el);
        matchedTrigger = el;
        break;
      }
      if (matchedTrigger) {
        stepRowCache.set(stepEl, { kind: 'trigger', node: matchedTrigger, childCount, firstChild });
        continue;
      }
      const anyBtn = stepEl.querySelector('button, [role="button"]');
      if (anyBtn) {
        stepRowCache.set(stepEl, { kind: 'button', node: anyBtn, childCount, firstChild });
        continue;
      }
      let matchedStatic = null;
      const staticRows = stepEl.querySelectorAll('div.flex-col > div.group.select-none');
      for (const el of staticRows) {
        if (el.hasAttribute('data-maga-own')) continue;
        if (el.closest(STEP_EXCLUDE_ANCESTOR_SEL)) continue;
        if (el.querySelector('pre, table')) continue;
        const p = el.parentElement;
        if (!p || p.firstElementChild !== el) continue;
        if (!el.querySelector('.shimmer-text-mask')) continue;
        stepStatics.add(el);
        matchedStatic = el;
        break;
      }
      if (matchedStatic) {
        // Running shimmer rows are transient; never cache them as settled.
        stepRowCache.delete(stepEl);
      } else {
        stepRowCache.set(stepEl, { kind: 'none', node: null, childCount, firstChild });
      }
    }
    syncAttrTargetSet('data-maga-step-trigger', stepTriggers);
    syncAttrTargetSet('data-maga-step-static', stepStatics);

    const hasToolsRows = new Set();
    const stepRowContainers = document.querySelectorAll('[data-step-rows="true"]');
    const rowTailStart = Math.max(0, stepRowContainers.length - 2);
    for (let i = 0; i < stepRowContainers.length; i += 1) {
      const row = stepRowContainers[i];
      const childCount = row.childElementCount;
      const firstChild = row.firstElementChild;
      const lastChild = row.lastElementChild;
      const isTail = i >= rowTailStart;
      const cached = !isTail ? hasToolsRowCache.get(row) : null;
      if (
        cached &&
        cached.childCount === childCount &&
        cached.firstChild === firstChild &&
        cached.lastChild === lastChild
      ) {
        if (cached.hasTools) hasToolsRows.add(row);
        continue;
      }
      const hasTools = Boolean(
        row.querySelector(
          '[data-testid="tool-group-collapsible"], :scope > [data-step-index] > div > div > div[role="button"][aria-expanded], [data-maga-step-trigger="1"]'
        )
      );
      if (hasTools) hasToolsRows.add(row);
      if (!isTail) {
        hasToolsRowCache.set(row, { childCount, firstChild, lastChild, hasTools });
      }
    }
    syncAttrTargetSet('data-maga-has-tools', hasToolsRows);

    const browserHoles = new Set();
    document.querySelectorAll('[data-browser-hole="true"]').forEach((hole) => {
      const host = hole.closest('[data-main-content-body], [data-side-panel-body]');
      if (host) browserHoles.add(host);
    });
    syncAttrTargetSet('data-maga-has-browser-hole', browserHoles);

    const actionCards = new Set();
    const actionCardWraps = new Set();
    const CHROME_RE = /\b(?:border|rounded-(?:md|lg|xl)|bg-(?:muted|secondary|card|accent|background|zinc|neutral|stone|slate))\b/;
    const ACTION_CARD_RE = /(?:^|\b)(?:Ran|Running)\b|已运行|正在运行|Exited with code/i;
    const turns = document.querySelectorAll('[data-testid="agent-response"]');
    const turnTailStart = Math.max(0, turns.length - 2);
    for (let ti = 0; ti < turns.length; ti += 1) {
      const turn = turns[ti];
      const isTail = ti >= turnTailStart;
      const childCount = turn.childElementCount;
      const firstChild = turn.firstElementChild;
      const lastChild = turn.lastElementChild;
      const btnCount = turn.getElementsByTagName('button').length;
      const cached = !isTail ? settledTurnActionCache.get(turn) : null;
      if (
        cached &&
        cached.childCount === childCount &&
        cached.firstChild === firstChild &&
        cached.lastChild === lastChild &&
        cached.btnCount === btnCount &&
        cached.cards.every((c) => c.isConnected && !c.hasAttribute('data-maga-own') && !stepTriggers.has(c))
      ) {
        for (const btn of cached.cards) {
          actionCards.add(btn);
          if (cached.wrapCandidates.has(btn) && btn.getAttribute('aria-expanded') !== 'true' && btn.parentElement) {
            actionCardWraps.add(btn.parentElement);
          }
        }
        continue;
      }

      const turnCards = [];
      const turnWrapCandidates = new Set();
      turn.querySelectorAll(':is(button, [role="button"])').forEach((btn) => {
        if (btn.hasAttribute('data-maga-own') || stepTriggers.has(btn)) return;
        const tid = btn.getAttribute('data-testid');
        if (
          tid === 'worked-for-collapsible' ||
          tid === 'tool-group-collapsible' ||
          tid === 'progress-updates-collapsible' ||
          tid === 'step-plan-chip' ||
          tid === 'changed-files-card-review' ||
          tid === 'markdown-table-menu' ||
          tid === 'thinking-collapsible-trigger'
        ) {
          return;
        }
        if (btn.matches('[role="combobox"], [aria-haspopup]')) return;
        if (
          btn.closest(
            '[data-markdown-root], [data-testid="planner-response-text"], .context-scope-mention, [data-maga-own], [data-testid="changed-files-card"], [data-testid="tool-group-collapsible"] + div'
          )
        ) {
          return;
        }
        if (btn.querySelector('pre, table')) return;
        const cls = typeof btn.className === 'string' ? btn.className : '';
        const p = btn.parentElement;
        const pCls = p && typeof p.className === 'string' ? p.className : '';
        const hasCardChrome = CHROME_RE.test(cls) || CHROME_RE.test(pCls);
        if (!hasCardChrome) return;
        const txt = readStepRowText(btn);
        if (!txt || txt.length > 240 || !ACTION_CARD_RE.test(txt)) return;
        actionCards.add(btn);
        turnCards.push(btn);
        if (
          p &&
          p.tagName === 'DIV' &&
          !p.hasAttribute('data-maga-own') &&
          p.children &&
          p.children.length === 1 &&
          CHROME_RE.test(pCls) &&
          !p.querySelector(
            'p, pre, [data-markdown-root], [data-testid="planner-response-text"], [data-testid="changed-files-card"]'
          )
        ) {
          turnWrapCandidates.add(btn);
          if (btn.getAttribute('aria-expanded') !== 'true') {
            actionCardWraps.add(p);
          }
        }
      });
      if (
        !isTail &&
        !turnHasWorkingHeading(turn) &&
        !turn.querySelector('[data-maga-running="1"], [data-testid="ephemeral-tool-status"], .ag-orbit-dots')
      ) {
        settledTurnActionCache.set(turn, {
          childCount,
          firstChild,
          lastChild,
          btnCount,
          cards: turnCards,
          wrapCandidates: turnWrapCandidates,
        });
      }
    }
    syncAttrTargetSet('data-maga-action-card', actionCards);
    syncAttrTargetSet('data-maga-action-card-wrap', actionCardWraps);
  }

  function handleAriaExpandedMutation(t) {
    if (!t || !t.getAttribute) return;
    invalidateTurnCachesForNode(t);
    const testid = t.getAttribute('data-testid');
    if (testid === 'worked-for-collapsible') {
      settledWorkedCache.delete(t);
      if (FEAT.stepUnfold && t.getAttribute('aria-expanded') === 'false' && !userToggled.has(t)) {
        if (workedKind.get(t) === 'tools') {
          applyWorkedInlineSummary(t, workedSummary.get(t) || '');
          return;
        }
        frame(() => {
          if (rtState.disposed || !FEAT.stepUnfold || !t.isConnected) return;
          if (t.getAttribute('aria-expanded') !== 'false' || userToggled.has(t)) return;
          const kind = workedKind.get(t);
          if (kind === 'tools') {
            applyWorkedInlineSummary(t, workedSummary.get(t) || '');
            return;
          }
          if (kind === 'prose') {
            tryToggleWorkedBtn(t);
            return;
          }
          if (!pendingProbes.has(t)) {
            pendingProbes.add(t);
            if (tryToggleWorkedBtn(t)) {
              frame(() => {
                pendingProbes.delete(t);
                if (!rtState.disposed && FEAT.stepUnfold && t.isConnected) classifyAndReconcileWorkedBtn(t);
              });
            } else {
              pendingProbes.delete(t);
            }
          }
        });
      }
      return;
    }
    if (testid === 'tool-group-collapsible') {
      const exp = t.getAttribute('aria-expanded');
      if (exp === 'true') {
        if (t.parentElement) {
          t.parentElement.querySelectorAll(':scope > .ag-collapse-ghost').forEach((g) => g.remove());
        }
        tryAutoCollapseToolGroup(t);
      } else if (exp === 'false') {
        if (programmaticToolCollapse.has(t)) {
          programmaticToolCollapse.delete(t);
          openSnapshots.delete(t);
          return;
        }
        if (autoCollapsedToolGroups.has(t) && !isToolGroupManuallyCollapsed(t) && toolGroupHasWaitingStep(t)) {
          autoCollapsedToolGroups.delete(t);
          autoCollapsedToolGroupRefs.delete(t);
          t.click();
          return;
        }
        if (FEAT.collapseAnim) animateCollapseIfNeeded(t);
      }
      return;
    }
  }

  function teardownWorkedInlineState() {
    settledWorkedCache = new WeakMap();
    document.querySelectorAll('.ag-worked-inline-summary').forEach((el) => el.remove());
    document.querySelectorAll('[data-ag-inline-stream]').forEach((el) => {
      el.removeAttribute('data-ag-inline-stream');
      el.removeAttribute('data-ag-inline-kind');
      el.removeAttribute('data-ag-has-plan-chip');
    });
    document.querySelectorAll('[data-ag-inline-worked]').forEach((el) => el.removeAttribute('data-ag-inline-worked'));
    document.querySelectorAll('[data-ag-has-summary]').forEach((el) => el.removeAttribute('data-ag-has-summary'));
  }

  function sync() {
    if (rtState.disposed) return;
    const panes = collectPanes();
    if (FEAT.stepUnfold) {
      const activeLastTurns = new Set(panes.filter((p) => p.isGenerating && p.lastTurn).map((p) => p.lastTurn));
      const workedBtns = document.querySelectorAll('button[data-testid="worked-for-collapsible"]');
      const workedTailStart = Math.max(0, workedBtns.length - 2);
      for (let bi = 0; bi < workedBtns.length; bi += 1) {
        const btn = workedBtns[bi];
        const isTail = bi >= workedTailStart;
        const wrap = resolveWorkedStreamHost(btn);
        const panel = resolveWorkedPanel(btn);
        const exp = btn.getAttribute('aria-expanded');
        const cached = !isTail && !pendingProbes.has(btn) ? settledWorkedCache.get(btn) : null;
        if (
          cached &&
          cached.expanded === exp &&
          cached.wrap === wrap &&
          cached.panel === panel &&
          cached.kind === workedKind.get(btn) &&
          btn.hasAttribute('data-ag-inline-worked') &&
          (!wrap || (wrap.hasAttribute('data-ag-inline-stream') && wrap.childElementCount === cached.wrapChildCount)) &&
          (!panel || panel.childElementCount === cached.panelChildCount) &&
          !btn.classList?.contains?.('hidden') &&
          !findWorkedCollapsibleFiberActive(btn) &&
          !(cached.turn && activeLastTurns.has(cached.turn)) &&
          !(cached.subConv && cached.subConv.getAttribute('data-agy-sub-active') === '1') &&
          ((exp === 'false' && cached.kind === 'tools') || (exp === 'true' && cached.kind === 'prose'))
        ) {
          continue;
        }

        if (wrap) {
          if (!wrap.hasAttribute('data-ag-inline-stream')) {
            wrap.setAttribute('data-ag-inline-stream', 'true');
          }
          const hasPlanChip = Boolean(wrap.querySelector('button[data-testid="step-plan-chip"]'));
          if (hasPlanChip) {
            if (!wrap.hasAttribute('data-ag-has-plan-chip')) wrap.setAttribute('data-ag-has-plan-chip', 'true');
          } else if (wrap.hasAttribute('data-ag-has-plan-chip')) {
            wrap.removeAttribute('data-ag-has-plan-chip');
          }
        }
        if (!btn.hasAttribute('data-ag-inline-worked')) {
          btn.setAttribute('data-ag-inline-worked', 'true');
        }
        if (exp === 'true') {
          classifyAndReconcileWorkedBtn(btn, panes);
        } else {
          const kind = workedKind.get(btn);
          if (kind === 'tools' && !userToggled.has(btn) && isWorkedTurnActive(btn, panel, panes)) {
            workedKind.delete(btn);
            settledWorkedCache.delete(btn);
            applyWorkedInlineSummary(btn, '');
            if (wrap && wrap.hasAttribute('data-ag-inline-kind')) wrap.removeAttribute('data-ag-inline-kind');
            tryToggleWorkedBtn(btn);
          } else if (userToggled.has(btn) || kind === 'tools') {
            if (kind === 'tools') {
              if (wrap && wrap.getAttribute('data-ag-inline-kind') !== 'tools') {
                wrap.setAttribute('data-ag-inline-kind', 'tools');
              }
              applyWorkedInlineSummary(btn, workedSummary.get(btn) || '');
            }
          } else if (kind === 'prose') {
            tryToggleWorkedBtn(btn);
          } else if (!pendingProbes.has(btn)) {
            pendingProbes.add(btn);
            if (tryToggleWorkedBtn(btn)) {
              frame(() => {
                pendingProbes.delete(btn);
                if (!rtState.disposed && FEAT.stepUnfold && btn.isConnected) {
                  classifyAndReconcileWorkedBtn(btn, panes);
                }
              });
            } else {
              pendingProbes.delete(btn);
            }
          }
        }

        if (!isTail && !pendingProbes.has(btn)) {
          const postExp = btn.getAttribute('aria-expanded');
          const postKind = workedKind.get(btn);
          if (
            ((postExp === 'false' && postKind === 'tools') || (postExp === 'true' && postKind === 'prose')) &&
            !isWorkedTurnActive(btn, resolveWorkedPanel(btn), panes)
          ) {
            settledWorkedCache.set(btn, {
              wrap,
              panel: resolveWorkedPanel(btn),
              turn: btn.closest ? btn.closest('[data-testid="agent-response"]') : null,
              subConv: btn.closest ? btn.closest('[data-testid="subagent-tab-conversation"]') : null,
              expanded: postExp,
              kind: postKind,
              wrapChildCount: wrap ? wrap.childElementCount : 0,
              panelChildCount: resolveWorkedPanel(btn) ? resolveWorkedPanel(btn).childElementCount : 0,
            });
          } else {
            settledWorkedCache.delete(btn);
          }
        }
      }
    } else {
      teardownWorkedInlineState();
    }
    reconcileToolGroupButtons(document);
    if (FEAT.collapseAnim) captureOpenToolPanels();
    syncCustomDomFlags();
    syncRunningToolIndicators(panes);
    syncInlinePillBoundaries();
    syncCodeBlocks();
    eosLeakQuarantine.sync();
  }

  function dispose() {
    try {
      eosLeakQuarantine.dispose();
    } catch {}
    try {
      teardownCodeBlocks();
    } catch {}
    if (timerIntervalId) {
      clearInterval(timerIntervalId);
      timerIntervalId = null;
    }
    activeTimerEntries.clear();
    autoCollapsedToolGroupRefs.clear();
    hasToolsRowCache = new WeakMap();
    settledTurnActionCache = new WeakMap();
    settledWorkedCache = new WeakMap();
    document.removeEventListener('click', onDocClick, true);
    restoreInlinePillBoundaries();
    document.querySelectorAll('.ag-collapse-ghost, .ag-orbit-dots, .ag-elapsed-timer').forEach((el) => el.remove());
    document.querySelectorAll('[data-maga-action-card]').forEach((el) => el.removeAttribute('data-maga-action-card'));
    document.querySelectorAll('[data-maga-action-card-wrap]').forEach((el) => el.removeAttribute('data-maga-action-card-wrap'));
    document.querySelectorAll('[data-maga-step-trigger]').forEach((el) => el.removeAttribute('data-maga-step-trigger'));
    document.querySelectorAll('[data-maga-step-static]').forEach((el) => el.removeAttribute('data-maga-step-static'));
    document.querySelectorAll('[data-maga-running]').forEach((el) => el.removeAttribute('data-maga-running'));
    document.querySelectorAll('[data-maga-user-collapsed]').forEach((el) => el.removeAttribute('data-maga-user-collapsed'));
    stepRowCache = new WeakMap();
    teardownWorkedInlineState();
  }

  return {
    sync,
    syncCustomDomFlags,
    collectPanes,
    syncRunningToolIndicators,
    handleAriaExpandedMutation,
    reconcileToolGroupButtons,
    teardownCodeBlocks,
    restoreInlinePillBoundaries,
    dispose,
  };
}
