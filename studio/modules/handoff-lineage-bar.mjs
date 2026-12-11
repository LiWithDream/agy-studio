/**
 * Composer-Top Handoff Lineage, Escort Receipt & Repo Pitfall Radar Bar (`#agy-handoff-lineage-bar`):
 * - Single-observer MagaKernel citizen (`data-maga-own="1"` + `OWN_HOST_IDS`).
 * - Renders 0 pixels (`hidden` / not mounted) when a Hop-0 session has no real signal.
 * - Unlocks Hop-0 visibility when real signal exists (`forward`, `ancestor`, `charterSummary.hasSignal`,
 *   `charterSummary.latestReceipt`, `repoPitfalls.length > 0`, or explicit `charterForceVisible`).
 * - Surfaces Escort Receipt badge (`⚡ 压缩 #n 已补注 k 条`), Stage 2 Repo Pitfall Radar pill with
 *   inline `[一键护航]` + `[查看]`, and non-zero active hard-fact chips only.
 */
import { getMainComposerBox, makeOwnEl } from '../core/composer-dom.mjs';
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
  let els = null;
  let charterCardView = null;
  let linkedBox = null;
  let dismissTimer = 0;
  let dismissingCid = '';
  let currentCid = '';
  let currentTargetCid = '';
  let lastLangZh = true;
  let lastRenderedPlan = null;
  const expandedByCid = new Map();

  const onStopClick = (fn) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    fn(e);
  };

  function callCharterIdOp(method, op, id) {
    if (disposed || !currentCid) return false;
    if (typeof handoffController?.[method] === 'function') {
      return handoffController[method](currentCid, id);
    }
    return handoffController?.updateCharter?.(currentCid, { op, id });
  }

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
    if (barEl && barEl.isConnected && els && charterCardView) return barEl;
    const existing = typeof document !== 'undefined' ? document.getElementById(HANDOFF_LINEAGE_BAR_ID) : null;
    barEl = existing || document.createElement('div');
    barEl.id = HANDOFF_LINEAGE_BAR_ID;
    barEl.className = 'agy-handoff-lineage-bar';
    markOwn(barEl);
    barEl.setAttribute('role', 'status');
    barEl.setAttribute('data-ag-i18n-ignore', '1');
    barEl.setAttribute('data-no-drag', '');
    barEl.replaceChildren();

    const icoEl = makeOwnEl('span', 'agy-hlb-ico', null, { 'aria-hidden': 'true' });
    renderAutonomyIconInto(icoEl, 'handed_off', { size: 12, className: 'agy-hlb-svg' });

    const tagEl = makeOwnEl('span', 'agy-hlb-tag');
    const prefixEl = makeOwnEl('span', 'agy-hlb-prefix');
    const targetEl = makeOwnEl('span', 'agy-hlb-target');
    const textEl = makeOwnEl('span', 'agy-hlb-text');
    textEl.append(tagEl, prefixEl, targetEl);

    const receiptChipBtn = makeOwnEl('button', 'agy-hlb-receipt-chip', null, {
      hidden: true,
      onClick: onStopClick(() => toggleDrawer()),
    });

    const mkChip = (cls) => makeOwnEl('span', `agy-hlb-chip ${cls}`, null, { hidden: true });
    const vetoChipEl = mkChip('agy-hlb-chip-veto');
    const deadChipEl = mkChip('agy-hlb-chip-dead');
    const quantChipEl = mkChip('agy-hlb-chip-quant');
    const phaseChipEl = mkChip('agy-hlb-chip-phase');
    const chipsWrapEl = makeOwnEl('span', 'agy-hlb-chips', null, { hidden: true });
    chipsWrapEl.append(vetoChipEl, deadChipEl, quantChipEl, phaseChipEl);

    const left = makeOwnEl('div', 'agy-hlb-left');
    left.append(icoEl, textEl, receiptChipBtn, chipsWrapEl);

    const expandBtn = makeOwnEl('button', 'agy-hlb-expand', null, {
      hidden: true,
      onClick: onStopClick(() => toggleDrawer()),
    });

    const jumpLblEl = makeOwnEl('span', 'agy-hlb-jump-lbl');
    const jumpBtn = makeOwnEl('button', 'agy-hlb-jump', null, {
      onClick: onStopClick(() => {
        const navCid = barEl?.getAttribute?.('data-target-cid') || currentTargetCid.replace(/^anc:/, '');
        if (!disposed && navCid && navCid !== 'charter') {
          handoffController?.openHandoffTarget?.(navCid);
        }
      }),
    });
    const chevSvg = createAutonomyIconSvg('chevron_right', {
      size: 11,
      className: 'agy-hlb-chev',
      doc: jumpBtn.ownerDocument,
    });
    jumpBtn.append(jumpLblEl);
    if (chevSvg) jumpBtn.appendChild(chevSvg);

    const dismissBtn = makeOwnEl('button', 'agy-hlb-dismiss', null, {
      'aria-label': L('隐藏交接提示', 'Dismiss handoff notice'),
      onClick: onStopClick(() => {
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
      }),
    });
    const closeSvg = createAutonomyIconSvg('close', {
      size: 12,
      className: 'agy-hlb-x',
      doc: dismissBtn.ownerDocument,
    });
    if (closeSvg) dismissBtn.append(closeSvg);
    else setLeafText(dismissBtn, '×');

    const topActionsEl = makeOwnEl('div', 'agy-hlb-actions');
    topActionsEl.append(expandBtn, jumpBtn, dismissBtn);
    const topRowEl = makeOwnEl('div', 'agy-hlb-top');
    topRowEl.append(left, topActionsEl);

    // Stage 2 Repo Pitfall Radar compact 1-line strip
    const radarTextEl = makeOwnEl('span', 'agy-hlb-radar-text');
    const radarEscortBtn = makeOwnEl('button', 'agy-hlb-radar-btn agy-hlb-radar-escort', null, {
      onClick: onStopClick(() => {
        if (disposed || radarEscortBtn.disabled) return;
        radarEscortBtn.disabled = true;
        void Promise.resolve(triggerEscortPitfalls(null)).finally(() => {
          if (radarEscortBtn) radarEscortBtn.disabled = false;
        });
      }),
    });
    const radarViewBtn = makeOwnEl('button', 'agy-hlb-radar-btn is-ghost agy-hlb-radar-view', null, {
      onClick: onStopClick(() => toggleDrawer()),
    });
    const radarActionsEl = makeOwnEl('div', 'agy-hlb-radar-actions');
    radarActionsEl.append(radarEscortBtn, radarViewBtn);
    const radarBarEl = makeOwnEl('div', 'agy-hlb-radar-bar', null, { hidden: true });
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
      onDismissRepoPitfall: (id) => callCharterIdOp('dismissRepoPitfall', 'dismiss_repo_pitfall', id),
      onDismissV4Item: (id) => callCharterIdOp('dismissV4Item', 'dismiss_v4_item', id),
      onResolveV4Item: (id) => callCharterIdOp('resolveV4Item', 'resolve_v4_item', id),
    });

    els = {
      topRowEl,
      topActionsEl,
      textEl,
      tagEl,
      prefixEl,
      targetEl,
      receiptChipBtn,
      chipsWrapEl,
      vetoChipEl,
      deadChipEl,
      quantChipEl,
      phaseChipEl,
      expandBtn,
      jumpBtn,
      jumpLblEl,
      dismissBtn,
      radarBarEl,
      radarTextEl,
      radarActionsEl,
      radarEscortBtn,
      radarViewBtn,
    };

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
    const mainBox = snapshot ? snapshot.mainBox : getMainComposerBox();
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

    const csSig = `${cs?.revision || 0}:${cs?.hasSignal ? 1 : 0}:${counts.vetoCount}:${counts.deadEndCount}:${counts.quantCount}:${isDiscuss ? 1 : 0}`;
    const receiptSig = receipt ? `${receipt.id}:${receipt.cpNum}:${receipt.count}:${receipt.isRepoPitfall ? 1 : 0}` : '';
    const radarSig = `${unescortedPitfalls.length}:${isRadarOnlyHop0 ? 1 : 0}`;
    const sig = `${cid}|${modeAttr}:${hopNum}|${activeTarget?.cid || ''}|${title}|${langTag}|${handoff.handedOff ? 1 : 0}|${expanded ? 1 : 0}|${csSig}|${receiptSig}|${radarSig}`;

    if (bar.getAttribute('data-sig') !== sig) {
      const {
        topRowEl,
        topActionsEl,
        textEl,
        tagEl,
        prefixEl,
        targetEl,
        receiptChipBtn,
        chipsWrapEl,
        vetoChipEl,
        deadChipEl,
        quantChipEl,
        phaseChipEl,
        expandBtn,
        jumpBtn,
        jumpLblEl,
        dismissBtn,
        radarBarEl,
        radarTextEl,
        radarActionsEl,
        radarEscortBtn,
        radarViewBtn,
      } = els;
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
      const dismissHost = isRadarOnlyHop0 ? radarActionsEl : topActionsEl;
      if (dismissBtn.parentElement !== dismissHost) dismissHost.appendChild(dismissBtn);

      if (!isRadarOnlyHop0) {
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
        const prefixTxt = isAncestorMode ? (isZh ? '续自' : 'From') : hasHop0Signal ? '' : isZh ? '已在' : 'Continued in';
        const displayTarget = isAncestorMode
          ? title
          : hasHop0Signal
            ? receipt || counts.total > 0
              ? ''
              : isDiscuss
                ? isZh
                  ? '等待讨论确认方案'
                  : 'Awaiting plan alignment'
                : isZh
                  ? '暂无已验证硬事实'
                  : 'No verified hard facts yet'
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
        if (textEl.title !== fullTitle) textEl.title = fullTitle;

        // Escort Receipt Priority chip
        receiptChipBtn.hidden = !(isCharterMode && receipt);
        if (isCharterMode && receipt) {
          setLeafText(receiptChipBtn, formatEscortReceiptChip(receipt, isZh));
          receiptChipBtn.title = isZh ? '点击展开检视补注项或一键划掉误报' : 'Click to inspect re-anchored items or dismiss';
        }

        // Non-zero Active Hard-Fact chips only (zero-count clutter omitted)
        if (isCharterMode) {
          const syncCountChip = (el, n, zhUnit, enUnit) => {
            el.hidden = n <= 0;
            if (n > 0) setLeafText(el, isZh ? `${n} ${zhUnit}` : `${n} ${enUnit}`);
          };
          syncCountChip(vetoChipEl, counts.vetoCount, '否决', 'veto');
          syncCountChip(deadChipEl, counts.deadEndCount, '死路', 'dead');
          syncCountChip(quantChipEl, counts.quantCount, '锚点', 'anchor');
          phaseChipEl.hidden = !isDiscuss;
          phaseChipEl.classList.toggle('is-discuss', isDiscuss);
          if (isDiscuss) setLeafText(phaseChipEl, isZh ? '待拍板' : 'Discuss');
          chipsWrapEl.hidden = vetoChipEl.hidden && deadChipEl.hidden && quantChipEl.hidden && phaseChipEl.hidden;
        } else {
          chipsWrapEl.hidden = true;
        }

        expandBtn.hidden = !isCharterMode;
        if (isCharterMode) {
          setLeafText(expandBtn, expanded ? (isZh ? '收起 ▴' : 'Hide ▴') : isZh ? '展开 ▾' : 'Details ▾');
          expandBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        }
        jumpBtn.hidden = !activeTarget?.cid;
        setLeafText(
          jumpLblEl,
          isAncestorMode ? (isZh ? '回看上跳' : 'Open parent') : isZh ? '前往新会话' : 'Open new'
        );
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
      if (dismissBtn.title !== dismissTitle) dismissBtn.title = dismissTitle;
      setAttr(dismissBtn, 'aria-label', dismissTitle);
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
    els = null;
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
