/**
 * 3-Tier Adaptive Turn Phase Auto-Fold (`desktop/modules/turn-phase-fold.mjs`):
 * - Single-observer MagaKernel citizen (zero standalone MutationObserver).
 * - Zero React node reparenting: hides collapsed phase nodes purely via `data-maga-phase-hidden="1"`
 *   and mounts `[data-maga-own="1"]` stage strips as siblings inside `turnBody`.
 * - Tier 1 (Orchestrator): Dynamic focus on `enter_plan_mode` / `exit_plan_mode` boundaries.
 * - Tier 2 (Single-model with `update_steps`): Dynamic focus on major step transitions.
 * - Tier 3 (Single-model without `update_steps`): Monolith process fold after final report.
 */
import { makeOwnEl } from '../core/composer-dom.mjs';
import {
  appendNode, dropAttr, findAll, findOne, hasAttr, markOwn, pageElements, readAttr, setAttr, stopEvent, writeAttr,
  ATTR_AG_I18N_IGNORE, ATTR_MAGA_OWN, ATTR_NO_DRAG, ATTR_SIG, SEL_AGENT_RESPONSE,
} from '../core/dom.mjs';
import {
  getActiveRouteCid, hasDocument, hasWindow, isArray, isCallable, isComposerRunning, isHandoffBusy, isZhUi, trimText,
  visitHostFibers,
} from '../core/env.mjs';
import { setBoundedMapEntry } from '../core/ui-helpers.mjs';
import { svgEl } from '../../studio/shared/dom-kit.mjs';
import { extractPlanModeEventsFromSteps } from '../../studio/shared/plan-mode-parse.mjs';
import { extractUpdateStepsMilestones, partitionTurnSegments } from '../../studio/shared/turn-phase-fold.mjs';

const ATTR_PHASE_HIDDEN = 'data-maga-phase-hidden';
const ATTR_PHASE_MANAGED = 'data-maga-phase-managed';
const ATTR_TPF_KEY = 'data-agy-tpf-key';
const WORKED_BTN_SEL = 'button[data-testid="worked-for-collapsible"]';
const TOOL_GROUP_BTN_SEL = 'button[data-testid="tool-group-collapsible"]';
const PROSE_SEL = '[data-testid="planner-response-text"], [data-markdown-root], .select-text, .prose, .markdown';
const PROSE_EXCL_SEL = 'button, [role="button"], [data-testid="system-message-row"], [data-testid="tool-group-collapsible"] + div';
const PENDING_UI_SEL = 'button:not(:disabled):is([data-testid*="accept"],[data-testid*="allow"],[data-testid*="approve"],[data-testid*="reject"],[data-testid*="deny"],[data-testid*="confirm"],[data-testid*="submit"]), [role="radiogroup"], textarea:not(:disabled), input:not(:disabled):not([type="hidden"]):not([type="checkbox"]):not([type="file"])';
const RUNNING_NODE_SEL = '[data-maga-running="1"], [data-testid="ephemeral-tool-status"], .ag-orbit-dots';
const ACTIVE_STATUS_RE = /^(?:CORTEX_STEP_STATUS_)?(?:PENDING|RUNNING|GENERATING|QUEUED)$/i;
const WAITING_STATUS_RE = /^(?:CORTEX_STEP_STATUS_)?WAITING$/i;

const ICON_SPECS = {
  plan: [['circle', { cx: '8', cy: '8', r: '6' }], ['polygon', { points: '10.6,5.4 9.1,9.1 5.4,10.6 6.9,6.9' }]],
  step_done: [['circle', { cx: '8', cy: '8', r: '5.8' }], ['path', { d: 'M5.5 8.1l1.7 1.7 3.3-3.4' }]],
  step_active: [['circle', { cx: '8', cy: '8', r: '5.8' }], ['circle', { cx: '8', cy: '8', r: '2.1', fill: 'currentColor', stroke: 'none' }]],
  layers: [['path', { d: 'M8 2.2L2.2 5.4 8 8.6l5.8-3.2L8 2.2z' }], ['path', { d: 'M2.2 8.4L8 11.6l5.8-3.2' }], ['path', { d: 'M2.2 11.4L8 14.6l5.8-3.2' }]],
  disclosure: [['polygon', { points: '5.5,3.5 11.5,8 5.5,12.5', fill: 'currentColor', stroke: 'none' }]],
};

function makeSvg(kind, { size = 12.5, className = 'agy-pm-svg', doc = hasDocument() ? document : null } = {}) {
  if (!doc || !isCallable(doc.createElementNS)) return null;
  const shapes = ICON_SPECS[kind] || ICON_SPECS.layers;
  return markOwn(
    svgEl(
      'svg',
      {
        doc, className, width: String(size), height: String(size), viewBox: '0 0 16 16',
        fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5',
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
      },
      shapes.map(([tag, attrs]) => svgEl(tag, { doc, ...attrs }))
    )
  );
}

function findTurnBody(turn) {
  if (!turn || !turn.children) return null;
  for (let i = 0; i < turn.children.length; i += 1) {
    const ch = turn.children[i];
    if (!ch || ch.tagName === 'H6' || hasAttr(ch, ATTR_MAGA_OWN)) continue;
    if (ch.querySelector?.(`${WORKED_BTN_SEL}, [data-step-index], ${PROSE_SEL}`)) return ch;
  }
  return null;
}

function collectFiberStepsForChild(el) {
  const allSteps = [];
  const seenStepRefs = new Set();
  const pushSteps = (arr) => {
    if (!isArray(arr)) return;
    for (let i = 0; i < arr.length; i += 1) {
      const s = arr[i];
      if (!s || seenStepRefs.has(s)) continue;
      seenStepRefs.add(s);
      allSteps.push(s);
    }
  };
  try {
    const workedBtns = findAll(el, WORKED_BTN_SEL);
    for (let i = 0; i < workedBtns.length; i += 1) {
      const steps = visitHostFibers(8, (f) => (isArray(f.memoizedProps?.segment?.steps) ? f.memoizedProps.segment.steps : undefined), workedBtns[i], { ancestors: true });
      pushSteps(steps);
    }
    const tgBtns = findAll(el, TOOL_GROUP_BTN_SEL);
    for (let i = 0; i < tgBtns.length; i += 1) {
      const steps = visitHostFibers(10, (f) => (isArray(f.memoizedProps?.steps) ? f.memoizedProps.steps : undefined), tgBtns[i], { ancestors: true });
      pushSteps(steps);
    }
  } catch {}
  return allSteps;
}

function childHasVisibleProse(el) {
  if (!el || !el.querySelectorAll) return false;
  const nodes = findAll(el, PROSE_SEL);
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    if (!trimText(n.textContent || '')) continue;
    const excl = n.closest?.(PROSE_EXCL_SEL);
    if (excl && el.contains(excl)) continue;
    return true;
  }
  return false;
}

function extractDurationFromWorkedBtn(btn) {
  const txt = trimText(btn?.textContent || '');
  const m = txt.match(/\b(\d+[hms](?:\s+\d+s)?)\b/);
  return m ? m[1] : '';
}

function extractSummaryHintFromChild(el, workedBtn) {
  const inlineSummary = workedBtn && findOne(workedBtn, '.ag-worked-inline-summary');
  if (inlineSummary && trimText(inlineSummary.textContent)) return trimText(inlineSummary.textContent);
  const tgBtn = findOne(el, TOOL_GROUP_BTN_SEL);
  if (tgBtn && trimText(tgBtn.textContent)) return trimText(tgBtn.textContent).slice(0, 64);
  return '';
}

function hasVisiblePendingUi(el) {
  if (!el || !el.querySelectorAll) return false;
  const nodes = findAll(el, PENDING_UI_SEL);
  const getStyle = hasWindow() && isCallable(window.getComputedStyle) ? window.getComputedStyle : null;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node) continue;
    if (node.closest?.(`[${ATTR_MAGA_OWN}="1"]`)) continue;
    let hidden = false;
    for (let cur = node; cur && cur !== el; cur = cur.parentElement) {
      if (
        cur.hidden ||
        hasAttr(cur, 'hidden') ||
        cur.classList?.contains?.('hidden') ||
        readAttr(cur, 'aria-hidden') === 'true' ||
        cur.style?.display === 'none'
      ) {
        hidden = true;
        break;
      }
      if (getStyle) {
        try {
          const cs = getStyle(cur);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) {
            hidden = true;
            break;
          }
        } catch {}
      }
    }
    if (!hidden) return true;
  }
  return false;
}

function getTurnStableId(turnBody) {
  if (!turnBody || !turnBody.children) return '';
  for (let i = 0; i < turnBody.children.length; i += 1) {
    const ch = turnBody.children[i];
    if (!ch || hasAttr(ch, ATTR_MAGA_OWN)) continue;
    const stepIdx = trimText(readAttr(ch, 'data-step-index') || '');
    if (stepIdx) return stepIdx;
  }
  return '';
}

function describeChild(el, index) {
  const workedBtn = findOne(el, WORKED_BTN_SEL);
  const hasWorked = Boolean(workedBtn);
  const steps = collectFiberStepsForChild(el);
  const planEvents = extractPlanModeEventsFromSteps(steps);
  const stepMilestones = extractUpdateStepsMilestones(steps);
  const hasProse = !hasWorked && childHasVisibleProse(el);

  const fiberRunning = steps.some((s) => [1, 2, 8].includes(s?.status) || ACTIVE_STATUS_RE.test(String(s?.status || '')));
  const fiberWaiting = steps.some((s) => s && (s.status === 9 || WAITING_STATUS_RE.test(String(s.status || '')) || (s.requestedInteraction && (s.status == null || [1, 2, 8].includes(s.status)))));
  const isRunning = fiberRunning || Boolean(findOne(el, RUNNING_NODE_SEL));
  const hasPendingUi = fiberWaiting || hasVisiblePendingUi(el);

  const kind = hasWorked ? 'worked' : hasProse ? 'prose' : 'other';
  return {
    index,
    kind,
    hasWorked,
    hasProse: hasProse || (hasWorked && childHasVisibleProse(el)),
    hasPendingUi,
    isRunning,
    planEvents,
    stepMilestones,
    durationText: extractDurationFromWorkedBtn(workedBtn),
    summaryHint: extractSummaryHintFromChild(el, workedBtn),
  };
}

function isTurnCurrentlyActive(turn, isLastTurnInDoc, cid) {
  if (!turn) return false;
  const h6 = findOne(turn, ':scope > h6');
  if (h6 && /正在工作|working/i.test(h6.textContent || '')) return true;
  if (findOne(turn, RUNNING_NODE_SEL)) return true;
  if (isLastTurnInDoc && (isComposerRunning() || isHandoffBusy(cid))) return true;
  return false;
}

export function createTurnPhaseFoldRuntime({ studioPrefs, planModeMarkers } = {}) {
  let disposed = false;
  let currentCid = '';
  const userPhasePref = new Map();
  const turnUserPrefs = new WeakMap();
  const stripToggleHandlers = new WeakMap();
  const mountedStrips = new Set();
  const managedTurns = new Set();
  const hiddenNodes = new Set();

  const isEnabled = () => {
    if (hasDocument() && readAttr(document.documentElement, 'data-agy-phase-auto-fold') === '0') return false;
    try {
      return studioPrefs?.get?.()?.phaseAutoFold !== false;
    } catch {
      return true;
    }
  };

  function clearTurnFoldState(turn, turnBody) {
    if (turn && hasAttr(turn, ATTR_PHASE_MANAGED)) dropAttr(turn, ATTR_PHASE_MANAGED);
    managedTurns.delete(turn);
    if (!turnBody) return;
    const children = Array.from(turnBody.children);
    for (let i = 0; i < children.length; i += 1) {
      const ch = children[i];
      if (!ch) continue;
      if (hasAttr(ch, ATTR_PHASE_HIDDEN)) {
        dropAttr(ch, ATTR_PHASE_HIDDEN);
        hiddenNodes.delete(ch);
      }
      if (hasAttr(ch, ATTR_TPF_KEY)) {
        ch.remove();
        mountedStrips.delete(ch);
      }
    }
  }

  function clearAll() {
    for (const s of Array.from(mountedStrips)) s.remove();
    mountedStrips.clear();
    for (const n of Array.from(hiddenNodes)) {
      if (n?.isConnected) dropAttr(n, ATTR_PHASE_HIDDEN);
    }
    hiddenNodes.clear();
    for (const t of Array.from(managedTurns)) {
      if (t?.isConnected) dropAttr(t, ATTR_PHASE_MANAGED);
    }
    managedTurns.clear();
  }

  function renderSimplePhaseStrip(strip, phase, { isZh, doc, expanded }) {
    const kind = phase.phaseKind;
    let iconKind = 'layers';
    let badgeText = '';
    let summaryText = '';
    if (kind === 'initial_plan') {
      iconKind = 'plan';
      badgeText = isZh ? '规划探索' : 'Initial Planning';
      summaryText = phase.summaryHint || (phase.durationText ? (isZh ? `耗时 ${phase.durationText}` : phase.durationText) : '');
    } else if (kind === 'step') {
      iconKind = phase.completed ? 'step_done' : 'step_active';
      badgeText = phase.stepNum && phase.total ? `${phase.stepNum}/${phase.total}` : (isZh ? '阶段' : 'Step');
      summaryText = phase.title || '';
    } else if (kind === 'step_prep') {
      iconKind = 'step_done';
      badgeText = isZh ? '前期准备' : 'Preparation';
      summaryText = phase.durationText ? (isZh ? `耗时 ${phase.durationText}` : phase.durationText) : '';
    } else {
      iconKind = 'layers';
      badgeText = isZh ? '执行过程' : 'Execution Process';
      const parts = [];
      if (phase.toolBlocks > 0) parts.push(isZh ? `${phase.toolBlocks} 轮工具` : `${phase.toolBlocks} tool blocks`);
      if (phase.proseBlocks > 0) parts.push(isZh ? `${phase.proseBlocks} 段过程说明` : `${phase.proseBlocks} notes`);
      if (phase.durationText) parts.push(phase.durationText);
      summaryText = parts.join(' · ');
    }

    const sig = `s|${kind}|${isZh ? 'zh' : 'en'}|${expanded ? 1 : 0}|${phase.completed ? 1 : 0}|${badgeText}|${summaryText}`;
    if (readAttr(strip, ATTR_SIG) === sig) return false;
    setAttr(strip, ATTR_SIG, sig);

    const itemEl = makeOwnEl('div', 'agy-pm-item agy-tpf-item', null, {
      doc, 'data-kind': kind, 'data-expanded': expanded ? '1' : '0',
      'data-proc-expanded': expanded ? '1' : '0',
      'data-completed': phase.completed ? '1' : '0',
    });
    const rowTitle = isZh
      ? (expanded ? '点击收起过程' : '点击展开过程')
      : (expanded ? 'Collapse process' : 'Expand process');
    const row = makeOwnEl('button', 'agy-pm-row', null, {
      doc, type: 'button', 'aria-expanded': expanded ? 'true' : 'false', title: rowTitle,
      onClick: (ev) => { stopEvent(ev); stripToggleHandlers.get(strip)?.(); },
    });
    const discWrap = makeOwnEl('span', 'agy-pm-disclosure', null, { doc, 'aria-hidden': 'true' });
    const discSvg = makeSvg('disclosure', { size: 11, className: 'agy-pm-svg', doc });
    if (discSvg) appendNode(discWrap, discSvg);
    appendNode(row, discWrap);
    const iconWrap = makeOwnEl('span', 'agy-pm-icon', null, { doc, 'aria-hidden': 'true' });
    const svg = makeSvg(iconKind, { size: 12.5, doc });
    if (svg) appendNode(iconWrap, svg);
    appendNode(row, iconWrap);
    appendNode(row, makeOwnEl('span', 'agy-pm-badge', badgeText, { doc }));
    if (summaryText) {
      appendNode(row, makeOwnEl('span', 'agy-pm-summary', summaryText, { doc, title: summaryText }));
    }
    appendNode(itemEl, row);
    strip.replaceChildren(itemEl);
    return true;
  }

  function syncTurn(turn, turnIdx, isLastTurnInDoc, { cid, isZh, doc }) {
    const turnBody = findTurnBody(turn);
    if (!turnBody) {
      clearTurnFoldState(turn, null);
      return;
    }

    const nativeChildren = [];
    const existingStripsByKey = new Map();
    for (let i = 0; i < turnBody.children.length; i += 1) {
      const ch = turnBody.children[i];
      if (!ch) continue;
      const tpfKey = readAttr(ch, ATTR_TPF_KEY);
      if (tpfKey) {
        existingStripsByKey.set(tpfKey, ch);
      } else if (!hasAttr(ch, ATTR_MAGA_OWN)) {
        nativeChildren.push(ch);
      }
    }

    if (nativeChildren.length === 0) {
      clearTurnFoldState(turn, turnBody);
      return;
    }

    const descriptors = nativeChildren.map((el, idx) => describeChild(el, idx));
    const isTurnActive = isTurnCurrentlyActive(turn, isLastTurnInDoc, cid);
    const result = partitionTurnSegments(descriptors, { isTurnActive });

    if (result.mode === 'none' || result.phases.length === 0) {
      clearTurnFoldState(turn, turnBody);
      return;
    }

    const markersEnabled = Boolean(planModeMarkers && (!isCallable(planModeMarkers.isEnabled) || planModeMarkers.isEnabled()));
    if (result.mode === 'orchestrator' && markersEnabled) {
      setAttr(turn, ATTR_PHASE_MANAGED, '1');
      managedTurns.add(turn);
    } else if (hasAttr(turn, ATTR_PHASE_MANAGED)) {
      dropAttr(turn, ATTR_PHASE_MANAGED);
      managedTurns.delete(turn);
    }

    const activeStripKeys = new Set();
    const shouldHideIdx = new Set();
    const lastAfterAnchor = new Map();
    const stableTurnId = getTurnStableId(turnBody);
    const turnMap = turnUserPrefs.get(turn);

    for (let pIdx = 0; pIdx < result.phases.length; pIdx += 1) {
      const phase = result.phases[pIdx];
      const stablePrefKey = stableTurnId ? `${cid}:s:${stableTurnId}:${phase.key}` : '';
      const hasPending = phase.memberIndices.some((mIdx) => descriptors[mIdx]?.hasPendingUi);
      const hasRunning = phase.memberIndices.some((mIdx) => descriptors[mIdx]?.isRunning);
      const hasProtected = hasPending || hasRunning;
      const rawPref = turnMap?.get(phase.key) ?? (stablePrefKey ? userPhasePref.get(stablePrefKey) : undefined);
      let userPref = rawPref && typeof rawPref === 'object' ? rawPref : (rawPref ? { state: rawPref, ackPending: false } : null);

      // If a pending approval resolved, clear ackPending so any future new approval auto-expands
      if (userPref && userPref.ackPending && !hasPending) {
        userPref = { state: userPref.state, ackPending: false };
        if (turnMap?.has(phase.key)) turnMap.set(phase.key, userPref);
        if (stablePrefKey && userPhasePref.has(stablePrefKey)) setBoundedMapEntry(userPhasePref, stablePrefKey, userPref, 160);
      }

      // If a NEW pending approval arrived after the user manually closed this phase, invalidate stale close and expand
      if (hasPending && userPref?.state === 'closed' && !userPref.ackPending) {
        userPref = null;
        turnMap?.delete(phase.key);
        if (stablePrefKey) userPhasePref.delete(stablePrefKey);
      }

      let collapsed = hasProtected ? false : phase.defaultCollapsed;
      if (userPref?.state === 'open') collapsed = false;
      else if (userPref?.state === 'closed') collapsed = true;

      const isEventPhase = (phase.phaseKind === 'exit' || phase.phaseKind === 'enter') && Boolean(phase.event);
      if (isEventPhase && !markersEnabled) continue;

      if (collapsed) {
        for (let k = 0; k < phase.memberIndices.length; k += 1) shouldHideIdx.add(phase.memberIndices[k]);
      }

      activeStripKeys.add(phase.key);
      let strip = existingStripsByKey.get(phase.key);
      if (!strip) {
        strip = makeOwnEl('div', 'agy-pm-strip agy-tpf-strip agy-tpf-only', null, {
          doc, [ATTR_TPF_KEY]: phase.key, [ATTR_AG_I18N_IGNORE]: '1', [ATTR_NO_DRAG]: '',
        });
      }
      if (isEventPhase && strip.classList.contains('agy-tpf-only')) {
        strip.classList.remove('agy-tpf-only');
      }

      // Position strip cleanly as a sibling in turnBody without reparenting any React child
      if (phase.mountBeforeIndex >= 0 && nativeChildren[phase.mountBeforeIndex]) {
        const refNode = nativeChildren[phase.mountBeforeIndex];
        if (strip.parentElement !== turnBody || strip.nextElementSibling !== refNode) {
          turnBody.insertBefore(strip, refNode);
        }
      } else if (phase.mountAfterIndex >= 0 && nativeChildren[phase.mountAfterIndex]) {
        const prevRef = lastAfterAnchor.get(phase.mountAfterIndex) || nativeChildren[phase.mountAfterIndex];
        if (strip.parentElement !== turnBody || prevRef.nextElementSibling !== strip) {
          turnBody.insertBefore(strip, prevRef.nextSibling);
        }
        lastAfterAnchor.set(phase.mountAfterIndex, strip);
      }
      mountedStrips.add(strip);

      const togglePhaseProcess = () => {
        if (disposed) return;
        const nextState = collapsed ? 'open' : 'closed';
        const nextEntry = { state: nextState, ackPending: nextState === 'closed' && hasPending };
        let m = turnUserPrefs.get(turn);
        if (!m) {
          m = new Map();
          turnUserPrefs.set(turn, m);
        }
        m.set(phase.key, nextEntry);
        if (stablePrefKey) setBoundedMapEntry(userPhasePref, stablePrefKey, nextEntry, 160);
        sync();
      };
      stripToggleHandlers.set(strip, togglePhaseProcess);

      if (isEventPhase && isCallable(planModeMarkers?.renderManagedEventStrip)) {
        planModeMarkers.renderManagedEventStrip(strip, phase.event, {
          cid,
          isZh,
          doc,
          processControl: {
            hasNodes: phase.memberIndices.length > 0,
            expanded: !collapsed,
            nodeCount: phase.memberIndices.length,
            onToggle: togglePhaseProcess,
          },
        });
      } else {
        renderSimplePhaseStrip(strip, phase, { isZh, doc, expanded: !collapsed });
      }
    }

    // Apply `data-maga-phase-hidden` purely via attribute toggling
    for (let i = 0; i < nativeChildren.length; i += 1) {
      const el = nativeChildren[i];
      if (shouldHideIdx.has(i)) {
        if (readAttr(el, ATTR_PHASE_HIDDEN) !== '1') writeAttr(el, ATTR_PHASE_HIDDEN, '1');
        hiddenNodes.add(el);
      } else if (hasAttr(el, ATTR_PHASE_HIDDEN)) {
        dropAttr(el, ATTR_PHASE_HIDDEN);
        hiddenNodes.delete(el);
      }
    }

    // Remove stale strips in this turnBody
    for (const [k, s] of existingStripsByKey.entries()) {
      if (!activeStripKeys.has(k)) {
        s.remove();
        mountedStrips.delete(s);
      }
    }
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const enabled = isEnabled();
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const isZh = snapshot ? snapshot.isZh : isZhUi();
    return { enabled, cid, isZh };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed || !hasDocument()) return false;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return false;
    if (plan.cid !== currentCid) currentCid = plan.cid || '';
    if (!plan.enabled) {
      clearAll();
      return false;
    }

    const doc = document;
    const turns = pageElements(SEL_AGENT_RESPONSE);
    const activeTurnSet = new Set(turns);
    for (let i = 0; i < turns.length; i += 1) {
      syncTurn(turns[i], i, i === turns.length - 1, { cid: currentCid, isZh: plan.isZh, doc });
    }
    for (const s of Array.from(mountedStrips)) {
      if (!s.isConnected) mountedStrips.delete(s);
    }
    for (const t of Array.from(managedTurns)) {
      if (!t.isConnected || !activeTurnSet.has(t)) managedTurns.delete(t);
    }
    for (const n of Array.from(hiddenNodes)) {
      if (!n.isConnected) hiddenNodes.delete(n);
    }
    return true;
  }

  function sync() {
    return disposed ? false : write(null, read(null));
  }

  if (isCallable(planModeMarkers?.setOnDigestUpdated)) {
    planModeMarkers.setOnDigestUpdated(() => {
      if (!disposed) sync();
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (isCallable(planModeMarkers?.setOnDigestUpdated)) planModeMarkers.setOnDigestUpdated(null);
    clearAll();
    userPhasePref.clear();
    currentCid = '';
  }

  return {
    topics: ['stream', 'composer', 'route', 'prefs', 'metrics'],
    read,
    write,
    sync,
    dispose,
  };
}
