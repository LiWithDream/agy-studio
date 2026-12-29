/**
 * Direct-click & dismiss action dispatcher for on-demand `#agy-autonomy-pill`.
 */
import { elementById } from '../../core/dom.mjs';
import { getActiveRouteCid, hasDocument, isCallable } from '../../core/env.mjs';

export function createAutonomyActions({
  resumeController, reviewController, compactController, handoffController, verifyLandSignal, reviewPopover,
  onPillVisualChange, isDisposed, collectSignals, getLastViewModel, syncPill,
} = {}) {
  function notifyFailure(msg) { if (!msg) return; try { window?.__agyStudio?.showProjectsFloatingNotice?.(msg); } catch {} }

  function openSettingsDrawer() {
    if (isCallable(window?.__agyStudio?.settings?.openDrawer)) { window.__agyStudio?.settings.openDrawer(); return true; }
    const trigger = hasDocument() ? elementById('agy-studio-sidebar-entry') : null;
    if (isCallable(trigger?.click)) { trigger.click(); return true; }
    return false;
  }

  function handleDirectPillClick() {
    if (isDisposed?.()) return false;
    const snap = collectSignals?.(getActiveRouteCid()) || null, vm = snap?.vm || getLastViewModel?.();
    if (!vm || vm.visible === false || vm.state === 'idle') return false;
    const cid = snap?.cid || vm.cid || getActiveRouteCid();
    const tr = (zh, en) => (snap?.isZh ? zh : en);
    switch (vm.state) {
      case 'reviewing':
        return Boolean(reviewController?.openActiveReview?.(cid));
      case 'resume':
        return Boolean(resumeController?.triggerResume?.(cid, snap?.resume?.lastIdx));
      case 'boost': {
        const brief = snap?.review?.boostBrief?.brief || '';
        void Promise.resolve(reviewController?.runBoost?.(cid, brief)).then((ok) => {
          if (ok === false) notifyFailure(tr('无法启动 /boost，请确认主输入框可用', 'Failed to launch /boost'));
        });
        return true;
      }
      case 'compact':
        void Promise.resolve(compactController?.triggerCompact?.(cid, snap?.compact?.request || null)).then((ok) => {
          if (ok === false) notifyFailure(tr('执行压缩失败，请确认输入框为空且对话空闲', 'Failed to run /compact'));
        });
        return true;
      case 'handoff':
        if (!cid || snap?.isHandoffBusy || snap?.handoff?.inFlight) return false;
        void handoffController?.executeHandoff?.({ cid, copyOnly: false });
        return true;
      case 'review_result':
      case 'review_ready':
        return Boolean(reviewPopover?.toggle?.({
          cid, cwd: snap?.verifyLand?.cwd || '', signal: snap?.verifyLand || null,
          anchorEl: hasDocument() ? elementById('agy-autonomy-pill') : null,
        }));
      default:
        return false;
    }
  }

  function handleSecondaryPillClick() {
    if (isDisposed?.()) return false;
    const snap = collectSignals?.(getActiveRouteCid()) || null, vm = snap?.vm || getLastViewModel?.();
    if (!vm || vm.visible === false || !vm.secondaryAction) return false;
    const cid = snap?.cid || vm.cid || getActiveRouteCid();
    const tr = (zh, en) => (snap?.isZh ? zh : en);
    if (vm.secondaryAction === 'compact') {
      void Promise.resolve(compactController?.triggerCompact?.(cid, snap?.compact?.request || null)).then((ok) => {
        if (ok === false) notifyFailure(tr('执行压缩失败，请确认输入框为空且对话空闲', 'Failed to run /compact'));
      });
      return true;
    }
    return false;
  }

  function handleDismissClick() {
    if (isDisposed?.()) return false;
    const vm = getLastViewModel?.();
    if (!vm || !vm.canDismiss) return false;
    const cid = vm.cid || getActiveRouteCid();
    if (!cid) return false;
    if (vm.dismissTarget === 'resume') { resumeController?.dismissResume?.(cid, vm.dismissPayload ?? null); } else if (vm.dismissTarget === 'compact') {
      compactController?.dismissCompact?.(cid, vm.dismissPayload || null, { persist: true });
    } else if (vm.dismissTarget === 'handoff') {
      handoffController?.dismissHandoff?.(cid);
    } else if (vm.dismissTarget === 'review') {
      verifyLandSignal?.dismissReview?.(cid);
      reviewPopover?.close?.();
    } else { return false; }
    const pillChanged = syncPill?.();
    if (pillChanged) onPillVisualChange?.();
    return true;
  }

  function dispose() {}

  return { handleDirectPillClick, handleSecondaryPillClick, handleDismissClick, openSettingsDrawer, dispose };
}
