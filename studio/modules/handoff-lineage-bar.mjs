/**
 * Composer-Top Handoff Lineage, Escort Receipt & Repo Pitfall Radar Bar (`#agy-handoff-lineage-bar`):
 * - Single-observer MagaKernel citizen (`data-maga-own="1"` + `OWN_HOST_IDS`).
 * - Renders 0 pixels (`hidden` / not mounted) when a Hop-0 session has no real signal.
 * - Unlocks Hop-0 visibility when real signal exists (`forward`, `ancestor`, `charterSummary.hasSignal`,
 *   `charterSummary.latestReceipt`, `repoPitfalls.length > 0`, or explicit `charterForceVisible`).
 * - Surfaces Escort Receipt badge (`⚡ 压缩 #n 已补注 k 条`), Stage 2 Repo Pitfall Radar pill with
 *   inline `[一键护航]` + `[查看]`, and non-zero active hard-fact chips only.
 */
import { isRowFlexParent, markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { getActiveRouteCid, isZhUi, L } from '../core/env.mjs';
import { createAutonomyIconSvg, renderAutonomyIconInto } from '../shared/autonomy-icons.mjs';
import {
  createLineageCharterCardView,
  formatEscortReceiptChip,
  getHardFactCounts,
  normalizeEscortReceipt,
} from './lineage-charter-card.mjs';

export const HANDOFF_LINEAGE_BAR_ID = 'agy-handoff-lineage-bar';

function getMainBox() {
  if (typeof document === 'undefined') return null;
  return (
    document.getElementById('antigravity.agentSidePanelInputBox') ||
    document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"]') ||
    null
  );
}

function isMotionReduced() {
  if (typeof document !== 'undefined' && document.documentElement?.getAttribute?.('data-agy-motion') === 'off') {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-reduced-motion: reduce)')?.matches) return true;
    } catch {}
  }
  return false;
}

export function createHandoffLineageBarRuntime({ handoffController, onVisibilityChange } = {}) {
  let disposed = false;
  let barEl = null;
  let topRowEl = null;
  let topActionsEl = null;
  let icoEl = null;
  let textEl = null;
  let tagEl = null;
  let prefixEl = null;
  let targetEl = null;
  let receiptChipBtn = null;
  let chipsWrapEl = null;
  let vetoChipEl = null;
  let deadChipEl = null;
  let quantChipEl = null;
  let phaseChipEl = null;
  let expandBtn = null;
  let jumpBtn = null;
  let jumpLblEl = null;
  let dismissBtn = null;
  let radarBarEl = null;
  let radarTextEl = null;
  let radarActionsEl = null;
  let radarEscortBtn = null;
  let radarViewBtn = null;
  let charterCardView = null;
  let linkedBox = null;
  let dismissTimer = 0;
  let dismissingCid = '';
  let currentCid = '';
  let currentTargetCid = '';
  let lastLangZh = true;
  let lastRenderedPlan = null;
  const expandedByCid = new Map();

  function setLinkedBox(nextBox) {
    if (linkedBox && linkedBox !== nextBox) {
      try {
        linkedBox.removeAttribute?.('data-agy-lineage');
      } catch {}
    }
    if (nextBox && nextBox.getAttribute?.('data-agy-lineage') !== '1') {
      setAttr(nextBox, 'data-agy-lineage', '1');
    }
    linkedBox = nextBox || null;
  }

  function clearDismissAnim() {
    if (dismissTimer) {
      clearTimeout(dismissTimer);
      dismissTimer = 0;
    }
    dismissingCid = '';
    if (barEl && barEl.hasAttribute?.('data-dismissing')) {
      barEl.removeAttribute('data-dismissing');
    }
  }

  function toggleDrawer(forceExpand = null) {
    if (disposed || !currentCid) return;
    const prev = Boolean(expandedByCid.get(currentCid));
    const nextExpanded = forceExpand === null ? !prev : Boolean(forceExpand);
    expandedByCid.set(currentCid, nextExpanded);
    if (nextExpanded) {
      void handoffController?.fetchCharterView?.(currentCid, false);
    }
    const livePlan = read(null);
    if (livePlan?.cid === currentCid) {
      write(null, livePlan);
    } else if (lastRenderedPlan && lastRenderedPlan.cid === currentCid) {
      const freshHandoff = handoffController?.getSignal?.(currentCid) || lastRenderedPlan.handoff;
      write(null, { ...lastRenderedPlan, handoff: freshHandoff });
    }
  }

  function triggerEscortPitfalls(ids = null) {
    if (disposed || !currentCid) return Promise.resolve(false);
    if (typeof handoffController?.escortRepoPitfalls === 'function') {
      return handoffController.escortRepoPitfalls(currentCid, ids);
    }
    if (typeof handoffController?.updateCharter === 'function') {
      const patch = Array.isArray(ids) && ids.length > 0 ? { op: 'escort_repo_pitfalls', ids, id: ids[0] } : { op: 'escort_repo_pitfalls' };
      return handoffController.updateCharter(currentCid, patch);
    }
    return Promise.resolve(false);
  }

  function ensureBarEl() {
    if (barEl && barEl.isConnected && charterCardView) return barEl;
    const existing = typeof document !== 'undefined' ? document.getElementById(HANDOFF_LINEAGE_BAR_ID) : null;
    if (existing) {
      markOwn(existing);
      barEl = existing;
      topRowEl = existing.querySelector('.agy-hlb-top');
      topActionsEl = existing.querySelector('.agy-hlb-actions');
      icoEl = existing.querySelector('.agy-hlb-ico');
      textEl = existing.querySelector('.agy-hlb-text');
      tagEl = existing.querySelector('.agy-hlb-tag');
      prefixEl = existing.querySelector('.agy-hlb-prefix');
      targetEl = existing.querySelector('.agy-hlb-target');
      receiptChipBtn = existing.querySelector('.agy-hlb-receipt-chip');
      chipsWrapEl = existing.querySelector('.agy-hlb-chips');
      vetoChipEl = existing.querySelector('.agy-hlb-chip-veto');
      deadChipEl = existing.querySelector('.agy-hlb-chip-dead');
      quantChipEl = existing.querySelector('.agy-hlb-chip-quant');
      phaseChipEl = existing.querySelector('.agy-hlb-chip-phase');
      expandBtn = existing.querySelector('.agy-hlb-expand');
      jumpBtn = existing.querySelector('.agy-hlb-jump');
      jumpLblEl = existing.querySelector('.agy-hlb-jump-lbl');
      dismissBtn = existing.querySelector('.agy-hlb-dismiss');
      radarBarEl = existing.querySelector('.agy-hlb-radar-bar');
      radarTextEl = existing.querySelector('.agy-hlb-radar-text');
      radarActionsEl = existing.querySelector('.agy-hlb-radar-actions');
      radarEscortBtn = existing.querySelector('.agy-hlb-radar-escort');
      radarViewBtn = existing.querySelector('.agy-hlb-radar-view');
      if (
        topRowEl &&
        topActionsEl &&
        icoEl &&
        textEl &&
        tagEl &&
        prefixEl &&
        targetEl &&
        receiptChipBtn &&
        chipsWrapEl &&
        vetoChipEl &&
        deadChipEl &&
        quantChipEl &&
        phaseChipEl &&
        expandBtn &&
        jumpBtn &&
        jumpLblEl &&
        dismissBtn &&
        radarBarEl &&
        radarTextEl &&
        radarActionsEl &&
        radarEscortBtn &&
        radarViewBtn &&
        charterCardView &&
        charterCardView.el.parentElement === existing
      ) {
        return barEl;
      }
    }

    barEl = existing || document.createElement('div');
    barEl.id = HANDOFF_LINEAGE_BAR_ID;
    barEl.className = 'agy-handoff-lineage-bar';
    markOwn(barEl);
    barEl.setAttribute('role', 'status');
    barEl.setAttribute('data-ag-i18n-ignore', '1');
    barEl.setAttribute('data-no-drag', '');
    barEl.replaceChildren();

    topRowEl = document.createElement('div');
    topRowEl.className = 'agy-hlb-top';
    markOwn(topRowEl);

    const left = document.createElement('div');
    left.className = 'agy-hlb-left';
    markOwn(left);
    icoEl = document.createElement('span');
    icoEl.className = 'agy-hlb-ico';
    markOwn(icoEl);
    icoEl.setAttribute('aria-hidden', 'true');
    renderAutonomyIconInto(icoEl, 'handed_off', { size: 12, className: 'agy-hlb-svg' });

    textEl = document.createElement('span');
    textEl.className = 'agy-hlb-text';
    markOwn(textEl);
    tagEl = document.createElement('span');
    tagEl.className = 'agy-hlb-tag';
    markOwn(tagEl);
    prefixEl = document.createElement('span');
    prefixEl.className = 'agy-hlb-prefix';
    markOwn(prefixEl);
    targetEl = document.createElement('span');
    targetEl.className = 'agy-hlb-target';
    markOwn(targetEl);
    textEl.append(tagEl, prefixEl, targetEl);

    receiptChipBtn = document.createElement('button');
    receiptChipBtn.type = 'button';
    receiptChipBtn.className = 'agy-hlb-receipt-chip';
    markOwn(receiptChipBtn);
    receiptChipBtn.hidden = true;
    receiptChipBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleDrawer();
    });

    chipsWrapEl = document.createElement('span');
    chipsWrapEl.className = 'agy-hlb-chips';
    markOwn(chipsWrapEl);
    chipsWrapEl.hidden = true;
    const mkChip = (cls) => {
      const sp = document.createElement('span');
      sp.className = `agy-hlb-chip ${cls}`;
      markOwn(sp);
      sp.hidden = true;
      return sp;
    };
    vetoChipEl = mkChip('agy-hlb-chip-veto');
    deadChipEl = mkChip('agy-hlb-chip-dead');
    quantChipEl = mkChip('agy-hlb-chip-quant');
    phaseChipEl = mkChip('agy-hlb-chip-phase');
    chipsWrapEl.append(vetoChipEl, deadChipEl, quantChipEl, phaseChipEl);

    left.append(icoEl, textEl, receiptChipBtn, chipsWrapEl);

    topActionsEl = document.createElement('div');
    topActionsEl.className = 'agy-hlb-actions';
    markOwn(topActionsEl);

    expandBtn = document.createElement('button');
    expandBtn.type = 'button';
    expandBtn.className = 'agy-hlb-expand';
    markOwn(expandBtn);
    expandBtn.hidden = true;
    expandBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleDrawer();
    });

    jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'agy-hlb-jump';
    markOwn(jumpBtn);
    jumpLblEl = document.createElement('span');
    jumpLblEl.className = 'agy-hlb-jump-lbl';
    markOwn(jumpLblEl);
    const chevSvg = createAutonomyIconSvg('chevron_right', {
      size: 11,
      className: 'agy-hlb-chev',
      doc: jumpBtn.ownerDocument,
    });
    jumpBtn.append(jumpLblEl);
    if (chevSvg) jumpBtn.appendChild(chevSvg);
    jumpBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const navCid = barEl?.getAttribute?.('data-target-cid') || currentTargetCid.replace(/^anc:/, '');
      if (!disposed && navCid && navCid !== 'charter') {
        handoffController?.openHandoffTarget?.(navCid);
      }
    });

    dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'agy-hlb-dismiss';
    markOwn(dismissBtn);
    dismissBtn.setAttribute('aria-label', L('隐藏交接提示', 'Dismiss handoff notice'));
    const closeSvg = createAutonomyIconSvg('close', {
      size: 12,
      className: 'agy-hlb-x',
      doc: dismissBtn.ownerDocument,
    });
    if (closeSvg) dismissBtn.append(closeSvg);
    else setLeafText(dismissBtn, '×');
    dismissBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (disposed || !currentCid || !currentTargetCid) return;
      const cidToDismiss = currentCid;
      const targetToDismiss = currentTargetCid;
      expandedByCid.delete(cidToDismiss);
      const shouldAnimate = Boolean(!isMotionReduced() && barEl && !barEl.hidden);
      if (shouldAnimate) {
        clearDismissAnim();
        dismissingCid = cidToDismiss;
        setAttr(barEl, 'data-dismissing', '1');
      }
      setLinkedBox(null);
      handoffController?.dismissStrip?.(cidToDismiss, targetToDismiss);
      if (shouldAnimate && barEl) {
        dismissTimer = setTimeout(() => {
          dismissTimer = 0;
          dismissingCid = '';
          if (barEl) {
            barEl.removeAttribute('data-dismissing');
            barEl.hidden = true;
          }
          onVisibilityChange?.();
        }, 120);
      } else if (barEl && !barEl.hidden) {
        barEl.hidden = true;
        onVisibilityChange?.();
      }
    });

    topActionsEl.append(expandBtn, jumpBtn, dismissBtn);
    topRowEl.append(left, topActionsEl);

    // Stage 2 Repo Pitfall Radar compact 1-line strip
    radarBarEl = document.createElement('div');
    radarBarEl.className = 'agy-hlb-radar-bar';
    markOwn(radarBarEl);
    radarBarEl.hidden = true;
    radarTextEl = document.createElement('span');
    radarTextEl.className = 'agy-hlb-radar-text';
    markOwn(radarTextEl);
    radarActionsEl = document.createElement('div');
    radarActionsEl.className = 'agy-hlb-radar-actions';
    markOwn(radarActionsEl);

    radarEscortBtn = document.createElement('button');
    radarEscortBtn.type = 'button';
    radarEscortBtn.className = 'agy-hlb-radar-btn agy-hlb-radar-escort';
    markOwn(radarEscortBtn);
    radarEscortBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (disposed || radarEscortBtn.disabled) return;
      radarEscortBtn.disabled = true;
      void Promise.resolve(triggerEscortPitfalls(null)).finally(() => {
        if (radarEscortBtn) radarEscortBtn.disabled = false;
      });
    });

    radarViewBtn = document.createElement('button');
    radarViewBtn.type = 'button';
    radarViewBtn.className = 'agy-hlb-radar-btn is-ghost agy-hlb-radar-view';
    markOwn(radarViewBtn);
    radarViewBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleDrawer();
    });

    radarActionsEl.append(radarEscortBtn, radarViewBtn);
    radarBarEl.append(radarTextEl, radarActionsEl);

    charterCardView = createLineageCharterCardView({
      onOpenHop: (hopCid) => {
        if (!disposed && hopCid) handoffController?.openHandoffTarget?.(hopCid);
      },
      onMutate: async (patch) => {
        if (disposed || !currentCid || typeof handoffController?.updateCharter !== 'function') return false;
        return handoffController.updateCharter(currentCid, patch);
      },
      onEscortRepoPitfalls: (ids) => triggerEscortPitfalls(ids),
      onDismissRepoPitfall: (id) => {
        if (disposed || !currentCid) return false;
        if (typeof handoffController?.dismissRepoPitfall === 'function') {
          return handoffController.dismissRepoPitfall(currentCid, id);
        }
        return handoffController?.updateCharter?.(currentCid, { op: 'dismiss_repo_pitfall', id });
      },
      onDismissV4Item: (id) => {
        if (disposed || !currentCid) return false;
        if (typeof handoffController?.dismissV4Item === 'function') {
          return handoffController.dismissV4Item(currentCid, id);
        }
        return handoffController?.updateCharter?.(currentCid, { op: 'dismiss_v4_item', id });
      },
      onResolveV4Item: (id) => {
        if (disposed || !currentCid) return false;
        if (typeof handoffController?.resolveV4Item === 'function') {
          return handoffController.resolveV4Item(currentCid, id);
        }
        return handoffController?.updateCharter?.(currentCid, { op: 'resolve_v4_item', id });
      },
    });

    barEl.append(topRowEl, radarBarEl, charterCardView.el);
    return barEl;
  }

  function mountBarNearBox(bar, mainBox) {
    const parent = mainBox.parentElement;
    const useParent =
      parent &&
      parent !== document.documentElement &&
      !isRowFlexParent(parent);
    setAttr(bar, 'data-agy-mount', useParent ? 'outside' : 'inside');
    if (useParent) {
      if (bar.parentElement !== parent || bar.nextElementSibling !== mainBox) {
        parent.insertBefore(bar, mainBox);
      }
    } else if (bar.parentElement !== mainBox || bar !== mainBox.firstElementChild) {
      mainBox.insertBefore(bar, mainBox.firstChild);
    }
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const isZh = snapshot ? snapshot.isZh : isZhUi();
    const mainBox = snapshot ? snapshot.mainBox : getMainBox();
    const handoff = cid && handoffController?.getSignal ? handoffController.getSignal(cid) : null;
    return { cid, isZh, mainBox, handoff };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed || typeof document === 'undefined') return false;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return false;

    const { cid, isZh, mainBox, handoff } = plan;
    lastLangZh = isZh;
    const forwardTarget = handoff?.handoffTarget || null;
    const ancestors = Array.isArray(handoff?.ancestors) ? handoff.ancestors : [];
    const parentTarget = !forwardTarget?.cid && ancestors.length > 0 ? ancestors[ancestors.length - 1] : null;
    const isAncestorMode = Boolean(!forwardTarget?.cid && parentTarget?.cid);
    const cs = handoff?.charterSummary || null;
    const receipt = normalizeEscortReceipt(cs?.latestReceipt || handoff?.charterView?.latestReceipt || null);
    const allRepoPitfalls = Array.isArray(handoff?.repoPitfalls) ? handoff.repoPitfalls : [];
    const activePitfalls = allRepoPitfalls.filter((p) => p && p.status !== 'dismissed');
    const unescortedPitfalls = activePitfalls.filter((p) => !p.escorted && p.status !== 'escorted');
    const hasHop0Signal = Boolean(
      !forwardTarget?.cid &&
        !isAncestorMode &&
        handoff?.statusReady !== false &&
        (cs?.hasSignal === true ||
          Boolean(receipt) ||
          activePitfalls.length > 0 ||
          Boolean(handoff?.charterForceVisible))
    );
    const isCharterMode = isAncestorMode || hasHop0Signal;
    const counts = getHardFactCounts(cs);
    const isDiscuss = Boolean(isCharterMode && (cs?.phase || handoff?.phase) === 'DISCUSS_PENDING');
    const showRadarBar = Boolean(!forwardTarget?.cid && unescortedPitfalls.length > 0);
    const isRadarOnlyHop0 = Boolean(
      hasHop0Signal &&
        showRadarBar &&
        !receipt &&
        counts.total === 0 &&
        !cs?.rootGoal &&
        !isDiscuss &&
        !handoff?.charterForceVisible
    );
    const activeTarget = forwardTarget?.cid ? forwardTarget : parentTarget;
    const dismissKeyTarget =
      isAncestorMode && activeTarget
        ? `anc:${activeTarget.cid}`
        : isRadarOnlyHop0
          ? 'radar'
          : hasHop0Signal
            ? 'charter'
            : activeTarget?.cid || '';
    const isDismissed = isAncestorMode
      ? Boolean(handoff?.ancestorStripDismissed)
      : isRadarOnlyHop0
        ? Boolean(handoff?.radarStripDismissed)
        : hasHop0Signal
          ? Boolean(handoff?.charterStripDismissed)
          : Boolean(handoff?.stripDismissed);
    const visible = Boolean(cid && mainBox && handoff?.enabled && (activeTarget?.cid || hasHop0Signal) && !isDismissed);
    const existingBar = barEl || document.getElementById(HANDOFF_LINEAGE_BAR_ID);
    const wasVisible = Boolean(existingBar && !existingBar.hidden);

    if (!visible) {
      setLinkedBox(null);
      if (dismissingCid && cid && dismissingCid === cid && barEl && !barEl.hidden) {
        currentCid = cid || '';
        currentTargetCid = '';
        return false;
      }
      clearDismissAnim();
      if (existingBar && !existingBar.hidden) {
        existingBar.hidden = true;
      }
      if (charterCardView) {
        charterCardView.render({
          cid: cid || '',
          expanded: false,
          loading: false,
          view: null,
          isZh: lastLangZh,
          saveNotice: '',
          repoPitfalls: [],
          workspaceTruth: null,
        });
      }
      currentCid = cid || '';
      currentTargetCid = '';
      if (wasVisible && !snapshot) onVisibilityChange?.();
      return wasVisible;
    }

    clearDismissAnim();
    currentCid = cid;
    currentTargetCid = dismissKeyTarget;
    lastRenderedPlan = { cid, isZh, mainBox, handoff };

    if (isCharterMode && handoffController?.consumeExpandCharterRequest?.(cid)) {
      expandedByCid.set(cid, true);
    }
    const expanded = isCharterMode && Boolean(expandedByCid.get(cid));
    if (expanded && !handoff?.charterView && !handoff?.charterLoading) {
      void handoffController?.fetchCharterView?.(cid, false);
    }

    const bar = ensureBarEl();
    mountBarNearBox(bar, mainBox);
    setLinkedBox(mainBox);
    const becameVisible = Boolean(bar.hidden || !wasVisible);
    if (bar.hidden) bar.hidden = false;

    const title = activeTarget ? String(activeTarget.title || activeTarget.cid.slice(0, 8)) : '';
    const hopNum = Number(handoff?.hopIndex || ancestors.length || 1);
    const langTag = isZh ? 'zh' : 'en';
    const modeAttr = forwardTarget?.cid ? 'forward' : isAncestorMode ? 'ancestor' : 'charter';

    const csSig = cs
      ? `${cs.revision || 0}:${cs.hasSignal ? 1 : 0}:${counts.vetoCount}:${counts.deadEndCount}:${counts.quantCount}:${isDiscuss ? 1 : 0}:${cs.rootGoal || ''}`
      : '';
    const receiptSig = receipt ? `${receipt.id}:${receipt.cpNum}:${receipt.count}:${receipt.isRepoPitfall ? 1 : 0}` : '';
    const radarSig = `${unescortedPitfalls.length}:${isRadarOnlyHop0 ? 1 : 0}`;
    const sig = `${cid}|${modeAttr}:${hopNum}|${activeTarget?.cid || ''}|${title}|${langTag}|${handoff.handedOff ? 1 : 0}|${expanded ? 1 : 0}|${csSig}|${receiptSig}|${radarSig}`;

    if (bar.getAttribute('data-sig') !== sig) {
      setAttr(bar, 'data-sig', sig);
      setAttr(bar, 'data-target-cid', activeTarget?.cid || 'charter');
      setAttr(bar, 'data-lineage-mode', modeAttr);
      if (isCharterMode) {
        setAttr(bar, 'data-agy-charter', '1');
        setAttr(bar, 'data-expanded', expanded ? '1' : '0');
      } else {
        bar.removeAttribute('data-agy-charter');
        bar.removeAttribute('data-expanded');
      }

      // Radar-only Hop-0 collapses into a single compact 1-line radar strip with dismiss button inline
      topRowEl.hidden = isRadarOnlyHop0;
      if (isRadarOnlyHop0) {
        if (dismissBtn.parentElement !== radarActionsEl) radarActionsEl.appendChild(dismissBtn);
      } else if (dismissBtn.parentElement !== topActionsEl) {
        topActionsEl.appendChild(dismissBtn);
      }

      if (!isRadarOnlyHop0) {
        const hasSummaryGoal = Boolean(isCharterMode && cs?.rootGoal);
        const tagTxt = isAncestorMode
          ? isZh
            ? `谱系 H${hopNum}`
            : `Hop ${hopNum}`
          : hasHop0Signal
            ? receipt
              ? isZh
                ? '护航回执'
                : 'Escort'
              : isZh
                ? '硬事实'
                : 'Anchors'
            : isZh
              ? '旧会话'
              : 'Handed off';
        const prefixTxt = isCharterMode
          ? hasSummaryGoal
            ? isZh
              ? '目标'
              : 'Goal'
            : isAncestorMode
              ? isZh
                ? '续自'
                : 'From'
              : ''
          : isZh
            ? '已在'
            : 'Continued in';
        const displayTarget = isCharterMode
          ? hasSummaryGoal
            ? cs.rootGoal
            : isAncestorMode
              ? title
              : ''
          : title;

        const fullTitle = isAncestorMode
          ? isZh
            ? `谱系第 ${hopNum} 跳 · 续自「${title}」（点击展开查看硬事实与护航回执）`
            : `Lineage Hop ${hopNum} · Continued from "${title}"`
          : hasHop0Signal
            ? isZh
              ? '已验证会话硬事实与护航回执 · 点击展开查看详情'
              : 'Verified session anchors & escort receipt · expand for details'
            : isZh
              ? `旧会话 · 已在 ${title} 中继续`
              : `Continued in ${title}`;

        setLeafText(tagEl, tagTxt);
        prefixEl.hidden = !prefixTxt;
        setLeafText(prefixEl, prefixTxt);
        targetEl.hidden = !displayTarget;
        setLeafText(targetEl, displayTarget);
        textEl.classList.toggle('is-compact', !prefixTxt && !displayTarget);
        if (textEl && textEl.title !== fullTitle) textEl.title = fullTitle;

        // Escort Receipt Priority chip
        if (isCharterMode && receipt) {
          receiptChipBtn.hidden = false;
          setLeafText(receiptChipBtn, formatEscortReceiptChip(receipt, isZh));
          receiptChipBtn.title = isZh ? '点击展开检视补注项或一键划掉误报' : 'Click to inspect re-anchored items or dismiss';
        } else {
          receiptChipBtn.hidden = true;
        }

        // Non-zero Active Hard-Fact chips only (zero-count clutter omitted)
        if (isCharterMode) {
          vetoChipEl.hidden = counts.vetoCount <= 0;
          if (counts.vetoCount > 0) {
            setLeafText(vetoChipEl, isZh ? `${counts.vetoCount} 否决` : `${counts.vetoCount} veto`);
          }
          deadChipEl.hidden = counts.deadEndCount <= 0;
          if (counts.deadEndCount > 0) {
            setLeafText(deadChipEl, isZh ? `${counts.deadEndCount} 死路` : `${counts.deadEndCount} dead`);
          }
          quantChipEl.hidden = counts.quantCount <= 0;
          if (counts.quantCount > 0) {
            setLeafText(quantChipEl, isZh ? `${counts.quantCount} 锚点` : `${counts.quantCount} anchor`);
          }
          phaseChipEl.hidden = !isDiscuss;
          if (isDiscuss) {
            setLeafText(phaseChipEl, isZh ? '待拍板' : 'Discuss');
            phaseChipEl.classList.add('is-discuss');
          } else {
            phaseChipEl.classList.remove('is-discuss');
          }
          chipsWrapEl.hidden = vetoChipEl.hidden && deadChipEl.hidden && quantChipEl.hidden && phaseChipEl.hidden;
        } else {
          chipsWrapEl.hidden = true;
        }

        if (expandBtn) {
          expandBtn.hidden = !isCharterMode;
          if (isCharterMode) {
            setLeafText(expandBtn, expanded ? (isZh ? '收起 ▴' : 'Hide ▴') : isZh ? '展开 ▾' : 'Details ▾');
            expandBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
          }
        }
        if (jumpBtn) {
          jumpBtn.hidden = !activeTarget?.cid;
          const jumpLbl = isAncestorMode
            ? isZh
              ? '回看上跳'
              : 'Open parent'
            : isZh
              ? '前往新会话'
              : 'Open new';
          setLeafText(jumpLblEl, jumpLbl);
        }
      }

      // Stage 2 Repo Pitfall Radar Pill
      radarBarEl.hidden = !showRadarBar;
      if (showRadarBar) {
        const n = unescortedPitfalls.length;
        setLeafText(
          radarTextEl,
          isZh
            ? `⚡ 同仓近 72h 捕获 ${n} 条实测死路`
            : `⚡ ${n} verified repo dead-end${n > 1 ? 's' : ''} captured (72h)`
        );
        setLeafText(radarEscortBtn, isZh ? '一键护航' : 'Escort');
        setLeafText(radarViewBtn, expanded ? (isZh ? '收起 ▴' : 'Hide ▴') : isZh ? '查看' : 'View');
        radarViewBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      }

      const dismissTitle = isZh ? '隐藏护航提示' : 'Dismiss lineage notice';
      if (dismissBtn) {
        if (dismissBtn.title !== dismissTitle) dismissBtn.title = dismissTitle;
        setAttr(dismissBtn, 'aria-label', dismissTitle);
      }
    }

    if (charterCardView) {
      charterCardView.render({
        cid,
        expanded,
        loading: Boolean(handoff?.charterLoading),
        view: handoff?.charterView || null,
        isZh: lastLangZh,
        saveNotice: handoff?.charterSaveNotice || '',
        repoPitfalls: activePitfalls,
        workspaceTruth: handoff?.workspaceTruth || null,
      });
    }
    if (becameVisible && !snapshot) onVisibilityChange?.();
    return true;
  }

  function sync() {
    if (disposed) return false;
    return write(null, read(null));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearDismissAnim();
    setLinkedBox(null);
    expandedByCid.clear();
    if (typeof document !== 'undefined') {
      (barEl || document.getElementById(HANDOFF_LINEAGE_BAR_ID))?.remove();
    }
    barEl = null;
    topRowEl = null;
    topActionsEl = null;
    icoEl = null;
    textEl = null;
    tagEl = null;
    prefixEl = null;
    targetEl = null;
    receiptChipBtn = null;
    chipsWrapEl = null;
    vetoChipEl = null;
    deadChipEl = null;
    quantChipEl = null;
    phaseChipEl = null;
    expandBtn = null;
    jumpBtn = null;
    jumpLblEl = null;
    dismissBtn = null;
    radarBarEl = null;
    radarTextEl = null;
    radarActionsEl = null;
    radarEscortBtn = null;
    radarViewBtn = null;
    charterCardView = null;
    lastRenderedPlan = null;
    currentCid = '';
    currentTargetCid = '';
  }

  return {
    topics: ['composer', 'route', 'prefs'],
    read,
    write,
    sync,
    dispose,
  };
}
