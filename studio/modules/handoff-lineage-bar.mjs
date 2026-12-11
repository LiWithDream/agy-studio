/**
 * Composer-Top Task Lineage, Escort Receipt & Repo Pitfall Bar (`#agy-handoff-lineage-bar`).
 */
import { getMainComposerBox, makeOwnEl } from '../core/composer-dom.mjs';
import { markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { getActiveRouteCid, isZhUi, L } from '../core/env.mjs';
import { mountComposerTopBar } from '../core/ui-helpers.mjs';
import { createAutonomyIconSvg, renderAutonomyIconInto } from '../shared/autonomy-icons.mjs';
import {
  collectBlockedReceiptIds,
  createLineageCharterCardView,
  formatEscortReceiptChip,
  getHardFactCounts,
  getMilestoneCount,
  normalizeEscortReceipt,
} from './lineage-charter-card.mjs';

export const HANDOFF_LINEAGE_BAR_ID = 'agy-handoff-lineage-bar';
const CJK_RE = /[\u3400-\u9fff]/;
const isLegacyEnPitfallStatement = (p) => { const s = String(p?.statement || p?.text || '').trim(); return Boolean(s) && !CJK_RE.test(s); };

function isMotionReduced() {
  if (typeof document !== 'undefined' && document.documentElement?.getAttribute?.('data-agy-motion') === 'off') return true;
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch {
    return false;
  }
}

export function createHandoffLineageBarRuntime({ handoffController, onVisibilityChange } = {}) {
  let disposed = false, barEl = null, els = null, charterCardView = null, linkedBox = null;
  let dismissTimer = 0, dismissingCid = '', currentCid = '', currentTargetCid = '', lastLangZh = true, lastRenderedPlan = null;
  const expandedByCid = new Map();

  const onStopClick = (fn) => (e) => { e.preventDefault(); e.stopPropagation(); fn(e); };

  function callCharterOp(method, op, arg, extra) {
    if (disposed || !currentCid) return Promise.resolve(false);
    return typeof handoffController?.[method] === 'function'
      ? handoffController[method](currentCid, arg)
      : handoffController?.updateCharter?.(currentCid, { op, ...extra });
  }
  const callCharterIdOp = (method, op, id) => callCharterOp(method, op, id, { id });

  function setLinkedBox(nextBox) {
    if (linkedBox && linkedBox !== nextBox) { try { linkedBox.removeAttribute?.('data-agy-lineage'); } catch {} }
    if (nextBox && nextBox.getAttribute?.('data-agy-lineage') !== '1') setAttr(nextBox, 'data-agy-lineage', '1');
    linkedBox = nextBox || null;
  }

  function clearDismissAnim() {
    if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = 0; }
    dismissingCid = '';
    if (barEl?.hasAttribute?.('data-dismissing')) barEl.removeAttribute('data-dismissing');
  }

  function renderCharter(opts = {}) {
    charterCardView?.render({
      cid: '', expanded: false, loading: false, view: null, isZh: lastLangZh,
      saveNotice: '', repoPitfalls: [], workspaceTruth: null, ...opts,
    });
  }

  function toggleDrawer(forceExpand = null) {
    if (disposed || !currentCid) return;
    const nextExpanded = forceExpand === null ? !expandedByCid.get(currentCid) : Boolean(forceExpand);
    expandedByCid.set(currentCid, nextExpanded);
    if (nextExpanded) void handoffController?.fetchCharterView?.(currentCid, false);
    const livePlan = read(null);
    if (livePlan?.cid === currentCid) write(null, livePlan);
    else if (lastRenderedPlan?.cid === currentCid) {
      write(null, { ...lastRenderedPlan, handoff: handoffController?.getSignal?.(currentCid) || lastRenderedPlan.handoff });
    }
  }

  function openPitfallsDrawer() {
    if (disposed || !currentCid) return;
    charterCardView?.setPitfallsExpanded?.(true, currentCid);
    toggleDrawer(true);
  }

  function triggerEscortPitfalls(ids = null) {
    if (disposed || !currentCid) return Promise.resolve(false);
    if (typeof handoffController?.escortRepoPitfalls === 'function') return handoffController.escortRepoPitfalls(currentCid, ids);
    if (typeof handoffController?.updateCharter === 'function') {
      return handoffController.updateCharter(
        currentCid,
        Array.isArray(ids) && ids.length > 0 ? { op: 'escort_repo_pitfalls', ids, id: ids[0] } : { op: 'escort_repo_pitfalls' }
      );
    }
    return Promise.resolve(false);
  }

  function ensureBarEl() {
    if (barEl?.isConnected && els && charterCardView) return barEl;
    barEl = (typeof document !== 'undefined' ? document.getElementById(HANDOFF_LINEAGE_BAR_ID) : null) || document.createElement('div');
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

    const receiptChipBtn = makeOwnEl('button', 'agy-hlb-receipt-chip', null, { hidden: true, onClick: onStopClick(() => toggleDrawer()) });
    const mkChip = (cls) => makeOwnEl('span', `agy-hlb-chip ${cls}`, null, { hidden: true });
    const milestoneChipEl = mkChip('agy-hlb-chip-ms');
    const agreeChipEl = mkChip('agy-hlb-chip-agree');
    const deadChipEl = mkChip('agy-hlb-chip-dead');
    const phaseChipEl = mkChip('agy-hlb-chip-phase');
    const chipsWrapEl = makeOwnEl('span', 'agy-hlb-chips', null, { hidden: true });
    chipsWrapEl.append(milestoneChipEl, agreeChipEl, deadChipEl, phaseChipEl);

    const radarPillBtn = makeOwnEl('button', 'agy-hlb-radar-pill', null, {
      hidden: true,
      onClick: onStopClick(() => openPitfallsDrawer()),
    });

    const left = makeOwnEl('div', 'agy-hlb-left');
    left.append(icoEl, textEl, receiptChipBtn, chipsWrapEl, radarPillBtn);

    const expandBtn = makeOwnEl('button', 'agy-hlb-expand', null, { hidden: true, onClick: onStopClick(() => toggleDrawer()) });
    const jumpLblEl = makeOwnEl('span', 'agy-hlb-jump-lbl');
    const jumpBtn = makeOwnEl('button', 'agy-hlb-jump', null, {
      onClick: onStopClick(() => {
        const navCid = barEl?.getAttribute?.('data-target-cid') || currentTargetCid.replace(/^anc:/, '');
        if (!disposed && navCid && navCid !== 'charter') handoffController?.openHandoffTarget?.(navCid);
      }),
    });
    const chevSvg = createAutonomyIconSvg('chevron_right', { size: 11, className: 'agy-hlb-chev', doc: jumpBtn.ownerDocument });
    jumpBtn.appendChild(jumpLblEl);
    if (chevSvg) jumpBtn.appendChild(chevSvg);

    const dismissBtn = makeOwnEl('button', 'agy-hlb-dismiss', null, {
      'aria-label': L('隐藏任务谱系条', 'Dismiss task lineage bar'),
      onClick: onStopClick(() => {
        if (disposed || !currentCid || !currentTargetCid) return;
        const cidToDismiss = currentCid;
        expandedByCid.delete(cidToDismiss);
        const shouldAnimate = Boolean(!isMotionReduced() && barEl && !barEl.hidden);
        if (shouldAnimate) { clearDismissAnim(); dismissingCid = cidToDismiss; setAttr(barEl, 'data-dismissing', '1'); }
        setLinkedBox(null);
        handoffController?.dismissStrip?.(cidToDismiss, currentTargetCid);
        if (shouldAnimate && barEl) {
          dismissTimer = setTimeout(() => {
            dismissTimer = 0; dismissingCid = '';
            if (barEl) { barEl.removeAttribute('data-dismissing'); barEl.hidden = true; }
            onVisibilityChange?.();
          }, 120);
        } else if (barEl && !barEl.hidden) {
          barEl.hidden = true;
          onVisibilityChange?.();
        }
      }),
    });
    const closeSvg = createAutonomyIconSvg('close', { size: 12, className: 'agy-hlb-x', doc: dismissBtn.ownerDocument });
    if (closeSvg) dismissBtn.appendChild(closeSvg); else setLeafText(dismissBtn, '×');

    const topActionsEl = makeOwnEl('div', 'agy-hlb-actions');
    topActionsEl.append(expandBtn, jumpBtn, dismissBtn);
    const topRowEl = makeOwnEl('div', 'agy-hlb-top');
    topRowEl.append(left, topActionsEl);

    const radarTextEl = makeOwnEl('span', 'agy-hlb-radar-text');
    const radarEscortBtn = makeOwnEl('button', 'agy-hlb-radar-btn agy-hlb-radar-escort', null, {
      onClick: onStopClick(() => {
        if (disposed || radarEscortBtn.disabled) return;
        radarEscortBtn.disabled = true;
        void Promise.resolve(triggerEscortPitfalls(null)).finally(() => { if (radarEscortBtn) radarEscortBtn.disabled = false; });
      }),
    });
    const radarViewBtn = makeOwnEl('button', 'agy-hlb-radar-btn is-ghost agy-hlb-radar-view', null, {
      onClick: onStopClick(() => {
        if (disposed || !currentCid) return;
        const nextOpen = !expandedByCid.get(currentCid);
        if (nextOpen) charterCardView?.setPitfallsExpanded?.(true, currentCid);
        toggleDrawer(nextOpen);
      }),
    });
    const radarActionsEl = makeOwnEl('div', 'agy-hlb-radar-actions');
    radarActionsEl.append(radarEscortBtn, radarViewBtn);
    const radarBarEl = makeOwnEl('div', 'agy-hlb-radar-bar', null, { hidden: true });
    radarBarEl.append(radarTextEl, radarActionsEl);

    charterCardView = createLineageCharterCardView({
      onOpenHop: (hopCid) => { if (!disposed && hopCid) handoffController?.openHandoffTarget?.(hopCid); },
      onMutate: async (patch) => (!disposed && currentCid && typeof handoffController?.updateCharter === 'function' ? handoffController.updateCharter(currentCid, patch) : false),
      onEscortRepoPitfalls: (ids) => triggerEscortPitfalls(ids),
      onDismissRepoPitfall: (id) => callCharterIdOp('dismissRepoPitfall', 'dismiss_repo_pitfall', id),
      onDismissRepoPitfalls: (ids) => callCharterOp('dismissRepoPitfalls', 'dismiss_repo_pitfalls', ids, { ids }),
      onDismissV4Item: (id) => callCharterIdOp('dismissV4Item', 'dismiss_v4_item', id),
      onDismissV4Items: (ids) => callCharterOp('dismissV4Items', 'dismiss_v4_items', ids, { ids }),
      onResolveV4Item: (id) => callCharterIdOp('resolveV4Item', 'resolve_v4_item', id),
      onDismissMilestone: (id) => callCharterIdOp('dismissMilestone', 'dismiss_milestone', id),
      onSetGoal: (text) => callCharterOp('setGoal', 'set_goal', text, { text }),
      onOpenArtifact: (filePath) => (!disposed && filePath && typeof handoffController?.openArtifact === 'function' ? handoffController.openArtifact(filePath, currentCid) : Promise.resolve(false)),
    });

    els = {
      topRowEl, topActionsEl, textEl, tagEl, prefixEl, targetEl, receiptChipBtn,
      chipsWrapEl, milestoneChipEl, agreeChipEl, deadChipEl, phaseChipEl, radarPillBtn,
      expandBtn, jumpBtn, jumpLblEl, dismissBtn,
      radarBarEl, radarTextEl, radarActionsEl, radarEscortBtn, radarViewBtn,
    };
    barEl.append(topRowEl, radarBarEl, charterCardView.el);
    return barEl;
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    return {
      cid,
      isZh: snapshot ? snapshot.isZh : isZhUi(),
      mainBox: snapshot ? snapshot.mainBox : getMainComposerBox(),
      handoff: cid && handoffController?.getSignal ? handoffController.getSignal(cid) : null,
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed || typeof document === 'undefined') return false;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return false;

    const { cid, isZh, mainBox, handoff } = plan;
    lastLangZh = isZh;
    const t = (zh, en) => (isZh ? zh : en);
    const forwardTarget = handoff?.handoffTarget || null;
    const ancestors = Array.isArray(handoff?.ancestors) ? handoff.ancestors : [];
    const parentTarget = !forwardTarget?.cid && ancestors.length > 0 ? ancestors[ancestors.length - 1] : null;
    const isAncestorMode = Boolean(!forwardTarget?.cid && parentTarget?.cid);
    const cs = handoff?.charterSummary || null;
    const rawPitfalls = Array.isArray(handoff?.repoPitfalls) ? handoff.repoPitfalls : [];
    const viewV4 = Array.isArray(handoff?.charterView?.v4Items) ? handoff.charterView.v4Items : [];
    const receipt = normalizeEscortReceipt(
      cs?.latestReceipt || handoff?.charterView?.latestReceipt || null,
      viewV4,
      { blockedIds: collectBlockedReceiptIds({ summary: cs, view: handoff?.charterView || null, v4Items: viewV4, repoPitfalls: rawPitfalls }) }
    );
    const activePitfalls = rawPitfalls.filter((p) => p && p.status !== 'dismissed');
    const unescortedPitfalls = activePitfalls.filter((p) => !p.escorted && p.status !== 'escorted');
    const counts = getHardFactCounts(cs);
    const milestoneCount = getMilestoneCount(cs, handoff?.charterView || null);
    const agreementCount = counts.vetoCount + counts.quantCount;
    const hasHop0Signal = Boolean(
      !forwardTarget?.cid &&
      !isAncestorMode &&
      handoff?.statusReady !== false &&
      (cs?.hasSignal === true || milestoneCount > 0 || receipt || activePitfalls.length > 0 || handoff?.charterForceVisible)
    );
    const isCharterMode = isAncestorMode || hasHop0Signal;
    const isDiscuss = Boolean(isCharterMode && (cs?.phase || handoff?.phase) === 'DISCUSS_PENDING');
    const hasOtherSignals = Boolean(
      receipt || counts.total > 0 || milestoneCount > 0 || isAncestorMode || isDiscuss || handoff?.charterForceVisible
    );
    const hasUnescortedPitfalls = Boolean(!forwardTarget?.cid && unescortedPitfalls.length > 0);
    const isRadarOnlyHop0 = Boolean(hasHop0Signal && hasUnescortedPitfalls && !hasOtherSignals);
    const allUnescortedLegacyEn = Boolean(
      isZh && unescortedPitfalls.length > 0 && unescortedPitfalls.every(isLegacyEnPitfallStatement)
    );
    const useRadarBanner = Boolean(isRadarOnlyHop0 && !allUnescortedLegacyEn);
    const showRadarBar = useRadarBanner;
    const showRadarPill = Boolean(isCharterMode && !useRadarBanner && hasUnescortedPitfalls);

    const activeTarget = forwardTarget?.cid ? forwardTarget : parentTarget;
    const dismissKeyTarget = isAncestorMode && activeTarget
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
        currentCid = cid || ''; currentTargetCid = ''; return false;
      }
      clearDismissAnim();
      if (existingBar && !existingBar.hidden) existingBar.hidden = true;
      renderCharter({ cid: cid || '' });
      currentCid = cid || '';
      currentTargetCid = '';
      if (wasVisible && !snapshot) onVisibilityChange?.();
      return wasVisible;
    }

    clearDismissAnim();
    currentCid = cid;
    currentTargetCid = dismissKeyTarget;
    lastRenderedPlan = { cid, isZh, mainBox, handoff };
    if (isCharterMode && handoffController?.consumeExpandCharterRequest?.(cid)) expandedByCid.set(cid, true);
    const expanded = isCharterMode && Boolean(expandedByCid.get(cid));
    if (expanded && !handoff?.charterView && !handoff?.charterLoading) void handoffController?.fetchCharterView?.(cid, false);

    const bar = ensureBarEl();
    mountComposerTopBar(bar, mainBox);
    setLinkedBox(mainBox);
    const becameVisible = Boolean(bar.hidden || !wasVisible);
    if (bar.hidden) bar.hidden = false;

    const title = activeTarget ? String(activeTarget.title || activeTarget.cid.slice(0, 8)) : '';
    const hopNum = Number(handoff?.hopIndex || ancestors.length || 1);
    const modeAttr = forwardTarget?.cid ? 'forward' : isAncestorMode ? 'ancestor' : 'charter';
    const sig = `${cid}|${modeAttr}:${hopNum}|${activeTarget?.cid || ''}|${title}|${isZh ? 'zh' : 'en'}|${handoff.handedOff ? 1 : 0}|${expanded ? 1 : 0}|${cs?.revision || 0}:${cs?.hasSignal ? 1 : 0}:${milestoneCount}:${agreementCount}:${counts.deadEndCount}:${isDiscuss ? 1 : 0}|${receipt ? `${receipt.id}:${receipt.cpNum}:${receipt.count}:${receipt.isRepoPitfall ? 1 : 0}` : ''}|${unescortedPitfalls.length}:${useRadarBanner ? 1 : 0}:${showRadarPill ? 1 : 0}`;

    if (bar.getAttribute('data-sig') !== sig) {
      const e = els;
      setAttr(bar, 'data-sig', sig);
      setAttr(bar, 'data-target-cid', activeTarget?.cid || 'charter');
      setAttr(bar, 'data-lineage-mode', modeAttr);
      if (isCharterMode) { setAttr(bar, 'data-agy-charter', '1'); setAttr(bar, 'data-expanded', expanded ? '1' : '0'); }
      else { bar.removeAttribute('data-agy-charter'); bar.removeAttribute('data-expanded'); }

      e.topRowEl.hidden = useRadarBanner;
      const dismissHost = useRadarBanner ? e.radarActionsEl : e.topActionsEl;
      if (e.dismissBtn.parentElement !== dismissHost) dismissHost.appendChild(e.dismissBtn);

      if (!useRadarBanner) {
        const tagTxt = isAncestorMode
          ? t(`谱系 H${hopNum}`, `Hop ${hopNum}`)
          : hasHop0Signal
            ? t('任务谱系', 'Task Lineage')
            : t('旧会话', 'Handed off');
        const prefixTxt = isAncestorMode ? t('续自', 'From') : hasHop0Signal ? '' : t('已在', 'Continued in');
        const hasCountsOrReceipt = Boolean(receipt || milestoneCount > 0 || counts.total > 0);
        const displayTarget = isAncestorMode
          ? title
          : hasHop0Signal
            ? (hasCountsOrReceipt ? '' : isDiscuss ? t('等待讨论确认方案', 'Awaiting plan alignment') : showRadarPill ? '' : t('暂无任务谱系记录', 'No lineage records yet'))
            : title;
        const fullTitle = isAncestorMode
          ? t(`谱系第 ${hopNum} 跳 · 续自「${title}」（点击展开查看任务谱系）`, `Lineage Hop ${hopNum} · Continued from "${title}"`)
          : hasHop0Signal
            ? t('任务谱系 · 点击展开查看阶段进展、关键约定与已排除方案', 'Task Lineage · expand for milestones, agreements & ruled-out approaches')
            : t(`旧会话 · 已在 ${title} 中继续`, `Continued in ${title}`);

        setLeafText(e.tagEl, tagTxt);
        e.prefixEl.hidden = !prefixTxt; setLeafText(e.prefixEl, prefixTxt);
        e.targetEl.hidden = !displayTarget; setLeafText(e.targetEl, displayTarget);
        e.textEl.classList.toggle('is-compact', !prefixTxt && !displayTarget);
        if (e.textEl.title !== fullTitle) e.textEl.title = fullTitle;

        e.receiptChipBtn.hidden = !(isCharterMode && receipt);
        if (isCharterMode && receipt) {
          setLeafText(e.receiptChipBtn, formatEscortReceiptChip(receipt, isZh));
          e.receiptChipBtn.title = t('点击展开检视续接项或标记误报', 'Click to inspect kept items or dismiss');
        }

        if (isCharterMode) {
          const syncChip = (el, n, zhU, enS, enP = `${enS}s`) => {
            el.hidden = n <= 0;
            if (n > 0) setLeafText(el, t(`${n} ${zhU}`, `${n} ${n === 1 ? enS : enP}`));
          };
          syncChip(e.milestoneChipEl, milestoneCount, '进展', 'stage', 'stages');
          syncChip(e.agreeChipEl, agreementCount, '约定', 'rule', 'rules');
          syncChip(e.deadChipEl, counts.deadEndCount, '已排除', 'ruled out', 'ruled out');
          e.phaseChipEl.hidden = !isDiscuss;
          e.phaseChipEl.classList.toggle('is-discuss', isDiscuss);
          if (isDiscuss) setLeafText(e.phaseChipEl, t('待拍板', 'Discuss'));
          e.chipsWrapEl.hidden = e.milestoneChipEl.hidden && e.agreeChipEl.hidden && e.deadChipEl.hidden && e.phaseChipEl.hidden;
        } else {
          e.chipsWrapEl.hidden = true;
        }

        e.radarPillBtn.hidden = !showRadarPill;
        if (showRadarPill) {
          const n = unescortedPitfalls.length;
          setLeafText(e.radarPillBtn, t(`同仓避坑 ${n}`, `Repo ${n}`));
          e.radarPillBtn.title = t(`同仓近 72h 发现 ${n} 条避坑建议，点击展开查看`, `${n} repo pitfall tip${n > 1 ? 's' : ''} found (72h), click to inspect`);
        }

        e.expandBtn.hidden = !isCharterMode;
        if (isCharterMode) {
          setLeafText(e.expandBtn, expanded ? t('收起 ▴', 'Hide ▴') : t('展开 ▾', 'Details ▾'));
          e.expandBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        }
        e.jumpBtn.hidden = !activeTarget?.cid;
        setLeafText(e.jumpLblEl, isAncestorMode ? t('回看上跳', 'Open parent') : t('前往新会话', 'Open new'));
      }

      e.radarBarEl.hidden = !showRadarBar;
      if (showRadarBar) {
        const n = unescortedPitfalls.length;
        setLeafText(e.radarTextEl, t(`同仓近 72h 发现 ${n} 条避坑建议`, `${n} repo pitfall tip${n > 1 ? 's' : ''} found (72h)`));
        setLeafText(e.radarEscortBtn, t('带入会话', 'Bring in'));
        setLeafText(e.radarViewBtn, expanded ? t('收起 ▴', 'Hide ▴') : t('查看', 'View'));
        e.radarViewBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      }

      const dismissTitle = t('隐藏任务谱系条', 'Dismiss task lineage bar');
      if (e.dismissBtn.title !== dismissTitle) e.dismissBtn.title = dismissTitle;
      setAttr(e.dismissBtn, 'aria-label', dismissTitle);
    }

    renderCharter({
      cid, expanded, loading: Boolean(handoff?.charterLoading), view: handoff?.charterView || null,
      saveNotice: handoff?.charterSaveNotice || '', repoPitfalls: activePitfalls, workspaceTruth: handoff?.workspaceTruth || null,
    });
    if (becameVisible && !snapshot) onVisibilityChange?.();
    return true;
  }

  function sync() { return disposed ? false : write(null, read(null)); }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearDismissAnim();
    setLinkedBox(null);
    expandedByCid.clear();
    if (typeof document !== 'undefined') (barEl || document.getElementById(HANDOFF_LINEAGE_BAR_ID))?.remove();
    barEl = els = charterCardView = lastRenderedPlan = null;
    currentCid = currentTargetCid = '';
  }

  return { topics: ['composer', 'route', 'prefs'], read, write, sync, dispose };
}
