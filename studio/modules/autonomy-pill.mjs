/**
 * Unified Row-1 Autonomy Status Capsule (`#agy-autonomy-pill`) & Action Popover (`#agy-autonomy-menu`):
 * - Single-observer MagaKernel citizen (zero standalone MutationObserver).
 * - Consolidates Resume, Review Gate, Auto-Compact, and Compaction Handoff (`G >= 3`) into ONE calm
 *   Row-1 `<div>` capsule (`OWN_ROW1_PILL_IDS`) that never steals `:scope > button:first-of-type`.
 * - Priority hierarchy: `reviewing` > `resume` > `review` > `verify_land` > `compact` > `handoff` > `idle` (profile).
 */
import { markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { getActiveRouteCid, isComposerRunning, isConversationBusy, isHandoffBusy, isZhUi, L } from '../core/env.mjs';
import { renderAutonomyIconInto } from '../shared/autonomy-icons.mjs';
import { resolveAutonomyProfileState } from '../shared/prefs-schema.mjs';
import { createAutonomyActions } from './autonomy/actions.mjs';
import { createAutonomyFxController } from './autonomy/fx.mjs';
import { createAutonomyMenuController } from './autonomy/menu.mjs';
import {
  AUTONOMY_MENU_ID,
  AUTONOMY_PILL_ID,
  LEGACY_ROW1_NODE_IDS,
  cleanupLegacyRow1Pills,
  getProfileDisplayLabel,
  resolveAutonomyPillViewModel,
} from './autonomy/viewmodel.mjs';

export {
  AUTONOMY_MENU_ID,
  AUTONOMY_PILL_ID,
  LEGACY_ROW1_NODE_IDS,
  cleanupLegacyRow1Pills,
  getProfileDisplayLabel,
  resolveAutonomyPillViewModel,
};

export function createAutonomyPillRuntime({
  studioPrefs,
  motionThemes,
  resumeController,
  reviewController,
  compactController,
  handoffController,
  verifyLandController,
  onPillVisualChange,
} = {}) {
  const PILL_ID = AUTONOMY_PILL_ID;

  let disposed = false;
  let prevCid = '';
  let lastViewModel = null;

  function getMainBox() {
    return (
      document.getElementById('antigravity.agentSidePanelInputBox') ||
      document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"]')
    );
  }

  function collectSignals(
    cid = getActiveRouteCid(),
    isRunningArg = undefined,
    isBusyArg = undefined,
    isHandoffBusyArg = undefined
  ) {
    const prefs = studioPrefs?.get?.() || {};
    const profileState = resolveAutonomyProfileState(prefs);
    const resume = resumeController?.getSignal?.(cid) || null;
    const review = reviewController?.getSignal?.(cid) || null;
    const compact = compactController?.getSignal?.(cid) || null;
    const handoff = handoffController?.getSignal?.(cid) || null;
    const verifyLand = verifyLandController?.getSignal?.(cid) || null;
    const isZh = isZhUi();
    const isRunning = isRunningArg !== undefined ? Boolean(isRunningArg) : isComposerRunning();
    const isBusy = isBusyArg !== undefined ? Boolean(isBusyArg || isRunning) : isConversationBusy(cid, { isRunning });
    const handoffBusy =
      isHandoffBusyArg !== undefined ? Boolean(isHandoffBusyArg || isRunning) : isHandoffBusy(cid, { isRunning });
    const vm = resolveAutonomyPillViewModel({
      cid,
      prefs,
      profileState,
      isZh,
      isRunning,
      isBusy,
      isHandoffBusy: handoffBusy,
      resume,
      review,
      compact,
      handoff,
      verifyLand,
    });
    return {
      cid,
      prefs,
      profileState,
      resume,
      review,
      compact,
      handoff,
      verifyLand,
      isZh,
      isRunning,
      isBusy,
      isHandoffBusy: handoffBusy,
      vm,
    };
  }

  const fxCtl = createAutonomyFxController({
    studioPrefs,
    motionThemes,
    isDisposed: () => disposed,
  });

  let menuCtl = null;
  const actions = createAutonomyActions({
    studioPrefs,
    resumeController,
    reviewController,
    compactController,
    handoffController,
    verifyLandController,
    onPillVisualChange,
    isDisposed: () => disposed,
    isMenuOpen: () => Boolean(menuCtl?.isOpen()),
    getMenuEl: () => menuCtl?.getMenuEl() || null,
    closeMenu: () => menuCtl?.closeMenu(),
    renderMenuContents: (opts) => menuCtl?.renderMenuContents(opts),
    getLastMenuSnap: () => menuCtl?.getLastMenuSnap() || null,
    collectSignals,
    getLastViewModel: () => lastViewModel,
    syncPill: () => sync(),
  });

  menuCtl = createAutonomyMenuController({
    reviewController,
    handoffController,
    collectSignals,
    getBoostUiState: actions.getBoostUiState,
    onDelegatedClick: actions.handleMenuDelegatedClick,
    getMainBox,
    isDisposed: () => disposed,
  });

  function ensurePillEl() {
    let pill = document.getElementById(PILL_ID);
    if (pill && pill.tagName !== 'DIV') {
      // Defensive Row-1 invariant: top-level Row-1 pill MUST be a <div>, never a <button>
      pill.remove();
      pill = null;
    }
    if (!pill) {
      pill = document.createElement('div');
      pill.id = PILL_ID;
      pill.className = 'agy-autonomy-pill';
      markOwn(pill);
      pill.setAttribute('data-no-drag', '');
      pill.setAttribute('data-ag-i18n-ignore', '1');

      const canvas = document.createElement('canvas');
      canvas.className = 'agy-auto-fx';
      canvas.setAttribute('aria-hidden', 'true');

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'agy-auto-main';
      const ico = document.createElement('span');
      ico.className = 'agy-auto-ico';
      ico.setAttribute('aria-hidden', 'true');
      const lbl = document.createElement('span');
      lbl.className = 'agy-auto-label';
      const tight = document.createElement('span');
      tight.className = 'agy-auto-tight';
      const badge = document.createElement('span');
      badge.className = 'agy-auto-badge';
      badge.hidden = true;
      mainBtn.append(ico, lbl, tight, badge);

      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'agy-auto-dismiss';
      dismissBtn.hidden = true;
      dismissBtn.setAttribute('aria-label', L('关闭提示', 'Dismiss'));
      setLeafText(dismissBtn, '×');

      pill.append(canvas, mainBtn, dismissBtn);

      mainBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (lastViewModel?.reviewing) {
          menuCtl.closeMenu();
          reviewController?.openActiveReview?.(getActiveRouteCid());
          return;
        }
        if (menuCtl.isOpen()) menuCtl.closeMenu();
        else menuCtl.openMenu({ anchorEl: pill });
      });

      dismissBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        actions.handleDismissClick();
      });
    } else {
      markOwn(pill);
    }
    return pill;
  }

  function render(plan = null) {
    if (disposed || typeof document === 'undefined') return false;
    cleanupLegacyRow1Pills(document);

    const cid = plan ? plan.cid : getActiveRouteCid();
    const box = plan ? plan.box : getMainBox();
    const footer = plan ? plan.footer : box?.querySelector?.('.agy-composer-footer') || null;
    const leftGroup = plan ? plan.leftGroup : footer?.children?.[0] || null;

    if (cid !== prevCid) {
      prevCid = cid;
      menuCtl.closeMenu();
      fxCtl.stopFxLoop();
    }

    if (!footer || !leftGroup) {
      fxCtl.stopFxLoop();
      menuCtl.closeMenu();
      const existing = document.getElementById(PILL_ID);
      if (existing && !existing.hidden) {
        existing.hidden = true;
        return true;
      }
      return false;
    }

    const snap = collectSignals(
      cid,
      plan ? plan.isRunning ?? plan.running : undefined,
      plan ? plan.isBusy ?? plan.busy : undefined,
      plan ? plan.isHandoffBusy ?? plan.handoffBusy : undefined
    );
    const { vm } = snap;
    lastViewModel = vm;

    const pill = ensurePillEl();
    let pillVisualChanged = false;
    if (pill.parentElement !== leftGroup) {
      leftGroup.insertBefore(pill, leftGroup.firstChild);
      pillVisualChanged = true;
    }
    if (pill.hidden) {
      pill.hidden = false;
      pillVisualChanged = true;
    }

    const langTag = snap.isZh ? 'zh' : 'en';
    const sig = [
      cid,
      langTag,
      vm.state,
      vm.tone,
      vm.profile,
      vm.iconKind,
      vm.isCustom ? '1' : '0',
      vm.label,
      vm.tightLabel,
      vm.badgeText,
      vm.reviewing ? '1' : '0',
      vm.reviewerModel,
      vm.quotaBlocked ? '1' : '0',
      vm.linkedOpen ? '1' : '0',
      vm.canDismiss ? '1' : '0',
    ].join('|');

    if (pill.getAttribute('data-sig') !== sig) {
      pillVisualChanged = true;
      setAttr(pill, 'data-sig', sig);
      setAttr(pill, 'data-state', vm.state);
      setAttr(pill, 'data-tone', vm.tone);
      setAttr(pill, 'data-profile', vm.profile);
      setAttr(pill, 'data-custom', vm.isCustom ? '1' : '0');
      setAttr(pill, 'data-reviewing', vm.reviewing ? '1' : '0');
      setAttr(pill, 'data-reviewer-model', vm.reviewerModel);
      setAttr(pill, 'data-quota-blocked', vm.quotaBlocked ? '1' : '0');
      setAttr(pill, 'data-linked-open', vm.linkedOpen ? '1' : '0');

      const icoEl = pill.querySelector('.agy-auto-ico');
      const lblEl = pill.querySelector('.agy-auto-label');
      const tightEl = pill.querySelector('.agy-auto-tight');
      const badgeEl = pill.querySelector('.agy-auto-badge');
      const mainBtn = pill.querySelector('.agy-auto-main');
      const disBtn = pill.querySelector('.agy-auto-dismiss');

      if (icoEl) renderAutonomyIconInto(icoEl, vm.iconKind, { size: 13, className: 'agy-auto-svg' });
      if (lblEl) setLeafText(lblEl, vm.label);
      if (tightEl) setLeafText(tightEl, vm.tightLabel);
      if (badgeEl) {
        if (vm.badgeText) {
          setLeafText(badgeEl, vm.badgeText);
          if (badgeEl.hidden) badgeEl.hidden = false;
        } else if (!badgeEl.hidden) {
          badgeEl.hidden = true;
          setLeafText(badgeEl, '');
        }
      }
      if (mainBtn) {
        if (mainBtn.title !== vm.tip) mainBtn.title = vm.tip;
        setAttr(mainBtn, 'aria-label', `${vm.label}${vm.badgeText ? ` (${vm.badgeText})` : ''}`);
      }
      if (disBtn) {
        const wantHidden = !vm.canDismiss;
        if (disBtn.hidden !== wantHidden) disBtn.hidden = wantHidden;
        const dismissLbl = snap.isZh ? '关闭提示' : 'Dismiss';
        if (disBtn.title !== dismissLbl) disBtn.title = dismissLbl;
        setAttr(disBtn, 'aria-label', dismissLbl);
      }
    }

    if (vm.reviewing) {
      menuCtl.closeMenu();
      fxCtl.startFxLoop(pill.querySelector('.agy-auto-fx'), vm.reviewerModel);
    } else {
      fxCtl.stopFxLoop();
    }

    if (menuCtl.isOpen()) {
      const cardsRebuilt = menuCtl.renderMenuContents({ force: false, snapArg: snap });
      if (cardsRebuilt || pillVisualChanged) {
        menuCtl.positionMenu(pill);
      }
    }

    return pillVisualChanged;
  }

  const onCloseFloatingMenus = () => {
    if (disposed) return;
    menuCtl.closeMenu();
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('agy:close-floating-menus', onCloseFloatingMenus);
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    const pillChanged = sync();
    if (pillChanged) onPillVisualChange?.();
  });

  function mount() {
    if (disposed) return;
    cleanupLegacyRow1Pills();
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const box = snapshot ? snapshot.mainBox : getMainBox();
    const footer = box?.querySelector?.('.agy-composer-footer') || null;
    const leftGroup = footer?.children?.[0] || null;
    const isRunning = snapshot ? snapshot.isRunning : isComposerRunning();
    const isBusy = snapshot ? Boolean(snapshot.isBusy || isRunning) : isConversationBusy(cid, { isRunning });
    const isHandoffBusyFlag = snapshot ? Boolean(snapshot.isHandoffBusy || isRunning) : isHandoffBusy(cid, { isRunning });
    return { cid, box, footer, leftGroup, isRunning, isBusy, isHandoffBusy: isHandoffBusyFlag };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return false;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return false;
    return render(plan);
  }

  function sync() {
    if (disposed) return false;
    return write(null, read(null));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('agy:close-floating-menus', onCloseFloatingMenus);
    }
    fxCtl.dispose();
    menuCtl.dispose();
    actions.dispose();
    offStudioPrefs?.();
    if (typeof document !== 'undefined') {
      document.getElementById(PILL_ID)?.remove();
    }
    lastViewModel = null;
  }

  return {
    topics: ['composer', 'route', 'prefs', 'metrics', 'subagent'],
    mount,
    read,
    write,
    sync,
    dispose,
    openMenu: menuCtl.openMenu,
    closeMenu: menuCtl.closeMenu,
    getViewModel: () => lastViewModel || collectSignals(getActiveRouteCid()).vm,
  };
}
