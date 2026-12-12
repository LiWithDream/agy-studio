/**
 * Action dispatcher, boost brief UI state & plugin sync handlers for `#agy-autonomy-pill` and `#agy-autonomy-menu`.
 */
import { getActiveRouteCid } from '../../core/env.mjs';
import { desktopRpc } from '../../shared/rpc-client.mjs';
import { normalizeReviewerModel } from '../opus-gate-pill.mjs';

export function createAutonomyActions({
  studioPrefs,
  resumeController,
  reviewController,
  compactController,
  handoffController,
  verifyLandController,
  onPillVisualChange,
  isDisposed,
  isMenuOpen,
  getMenuEl,
  closeMenu,
  renderMenuContents,
  getLastMenuSnap,
  collectSignals,
  getLastViewModel,
  syncPill,
} = {}) {
  const boostUiByCid = new Map();

  function getBoostUiState(cid, prop) {
    if (!cid) return { propKey: '', editing: false, draft: null, sending: false, textareaEl: null, error: '' };
    const propKey = prop?.key || prop?.diffHash || String(prop?.ts || '');
    let st = boostUiByCid.get(cid);
    if (!st || (propKey && st.propKey && st.propKey !== propKey)) {
      st = { propKey, editing: false, draft: null, sending: false, textareaEl: null, error: '' };
      boostUiByCid.set(cid, st);
    } else if (propKey && !st.propKey) {
      st.propKey = propKey;
    }
    return st;
  }

  function notifyFailure(msg) {
    if (!msg) return;
    try {
      window?.__agClaudeUxBridge?.showProjectsFloatingNotice?.(msg);
    } catch {}
  }

  function syncActivatedPlugins(prev, after) {
    if (!desktopRpc.isAvailable()) return;
    if (prev?.opusGateMode === 'off' && after?.opusGateMode !== 'off') {
      desktopRpc.opus.plugin.sync();
    }
    if (prev?.autoCompactMode === 'off' && after?.autoCompactMode !== 'off') {
      desktopRpc.compact.plugin.sync();
    }
    if (prev?.anchorsMode === 'off' && after?.anchorsMode !== 'off') {
      desktopRpc.anchors.plugin.sync();
    }
    if (prev?.autonomyProfile === 'solo' && after?.autonomyProfile !== 'solo' && after?.fleetDelegationEnabled !== false) {
      desktopRpc.fleet.plugin.sync();
    }
  }

  function applyProfileWithPluginSync(nextProfile) {
    const prev = studioPrefs?.get?.() || {};
    if (typeof studioPrefs?.applyAutonomyProfile === 'function') {
      studioPrefs.applyAutonomyProfile(nextProfile);
    } else {
      studioPrefs?.patch?.({ autonomyProfile: nextProfile });
    }
    syncActivatedPlugins(prev, studioPrefs?.get?.() || {});
  }

  function applyResetProfileWithPluginSync() {
    const prev = studioPrefs?.get?.() || {};
    studioPrefs?.resetAutonomyProfile?.();
    syncActivatedPlugins(prev, studioPrefs?.get?.() || {});
  }

  function handleMenuDelegatedClick(e) {
    if (isDisposed?.()) return;
    const menuEl = getMenuEl?.();
    const btn = e.target?.closest?.('button');
    if (!btn || btn.disabled || !menuEl?.contains?.(btn)) return;

    const snap = getLastMenuSnap?.() || collectSignals(getActiveRouteCid());
    const { cid, prefs, resume, review, compact, handoff, isZh } = snap;
    const tr = (zh, en) => (isZh ? zh : en);
    const selectedModel = normalizeReviewerModel(prefs?.opusGateModel, 'opus');

    const profileKey = btn.getAttribute('data-agy-auto-profile');
    if (profileKey === 'solo' || profileKey === 'guarded' || profileKey === 'fleet') {
      applyProfileWithPluginSync(profileKey);
      renderMenuContents({ force: true });
      return;
    }

    const modelKey = btn.getAttribute('data-agy-auto-model');
    if (modelKey === 'opus' || modelKey === 'codex') {
      studioPrefs?.patch?.({ opusGateModel: modelKey });
      renderMenuContents({ force: true });
      return;
    }

    const action = btn.getAttribute('data-agy-auto-action') || '';
    if (!action) return;

    switch (action) {
      case 'close':
        closeMenu();
        return;
      case 'open-review':
        closeMenu();
        reviewController?.openActiveReview?.(cid);
        return;
      case 'resume':
        closeMenu();
        resumeController?.triggerResume?.(cid, resume?.lastIdx);
        return;
      case 'dismiss-resume':
        resumeController?.dismissResume?.(cid, resume?.lastIdx);
        renderMenuContents({ force: true });
        return;
      case 'review':
        closeMenu();
        void Promise.resolve(reviewController?.runReview?.(review?.proposal?.kind || 'review', selectedModel)).then((ok) => {
          if (ok === false) notifyFailure(tr('发起审查失败，请确认当前对话空闲且 Daemon 在线', 'Failed to start review'));
        });
        return;
      case 'dismiss-review':
        if (cid) boostUiByCid.delete(cid);
        reviewController?.dismissProposal?.(cid, review?.proposal || null);
        renderMenuContents({ force: true });
        return;
      case 'boost-toggle-edit': {
        const prop = review?.proposal;
        if (!cid || !prop) return;
        const bst = getBoostUiState(cid, prop);
        bst.editing = !bst.editing;
        bst.error = '';
        renderMenuContents({ force: true });
        if (bst.editing) bst.textareaEl?.focus?.();
        return;
      }
      case 'boost-send': {
        const prop = review?.proposal;
        if (!cid || !prop) return;
        const bst = getBoostUiState(cid, prop);
        bst.sending = true;
        bst.error = '';
        renderMenuContents({ force: true });
        const customDraft = bst.draft !== null && bst.draft !== undefined ? bst.draft : review?.boostBrief?.brief || '';
        void Promise.resolve(reviewController?.runBoost?.(cid, customDraft)).then((ok) => {
          if (isDisposed?.()) return;
          bst.sending = false;
          if (ok) {
            boostUiByCid.delete(cid);
            closeMenu();
          } else {
            bst.error = tr('无法派发 /boost，请确认主输入框可用', 'Failed to dispatch /boost');
            if (isMenuOpen?.()) renderMenuContents({ force: true });
          }
        });
        return;
      }
      case 'open-verify-land':
        closeMenu();
        verifyLandController?.openLandMenu?.(cid);
        return;
      case 'dismiss-verify-land':
        verifyLandController?.dismiss?.(cid);
        if (syncPill?.()) onPillVisualChange?.();
        renderMenuContents({ force: true });
        return;
      case 'compact':
        closeMenu();
        void Promise.resolve(compactController?.triggerCompact?.(cid, compact?.request || null)).then((ok) => {
          if (ok === false) notifyFailure(tr('执行压缩失败，请确认输入框无草稿且对话空闲', 'Failed to trigger /compact'));
        });
        return;
      case 'dismiss-compact':
        compactController?.dismissCompact?.(cid, compact?.request || null, { persist: true });
        renderMenuContents({ force: true });
        return;
      case 'handoff-draft':
        if (handoff?.composerDraft) {
          handoffController?.setNextStep?.(cid, handoff.composerDraft.slice(0, 2000));
          renderMenuContents({ force: true });
          menuEl?.querySelector('.agy-am-input')?.focus?.();
        }
        return;
      case 'handoff-open-target': {
        const targetCid = handoff?.handoffTarget?.cid;
        closeMenu();
        if (targetCid) handoffController?.openHandoffTarget?.(targetCid);
        return;
      }
      case 'handoff-open-ancestor': {
        const ancCid = btn.getAttribute('data-target-cid') || '';
        closeMenu();
        if (ancCid) handoffController?.openHandoffTarget?.(ancCid);
        return;
      }
      case 'handoff-launch':
        void handoffController?.executeHandoff?.({ cid, copyOnly: false, onSuccessClose: closeMenu });
        return;
      case 'handoff-copy':
        void handoffController?.executeHandoff?.({ cid, copyOnly: true });
        return;
      case 'handoff-inspect-charter':
        closeMenu();
        handoffController?.requestExpandCharter?.(cid);
        return;
      case 'cleanup-legacy-anchors':
        btn.disabled = true;
        void Promise.resolve(handoffController?.cleanupLegacyAnchors?.(cid)).finally(() => {
          if (!isDisposed?.() && isMenuOpen?.()) renderMenuContents({ force: true });
        });
        return;
      case 'reset-profile':
        applyResetProfileWithPluginSync();
        renderMenuContents({ force: true });
        return;
      case 'manual-review':
        closeMenu();
        void Promise.resolve(reviewController?.runReview?.('manual', selectedModel)).then((ok) => {
          if (ok === false) notifyFailure(tr('发起手动审查失败，请确认当前对话空闲且 Daemon 在线', 'Failed to start review'));
        });
        return;
      case 'manual-compact':
        closeMenu();
        void Promise.resolve(compactController?.triggerCompactNow?.(cid)).then((ok) => {
          if (ok === false) notifyFailure(tr('当前会话暂不可压缩', 'Cannot compact right now'));
        });
        return;
      case 'open-settings':
        closeMenu();
        if (typeof window?.__agyStudioSettings?.openDrawer === 'function') {
          window.__agyStudioSettings.openDrawer();
        } else {
          document.getElementById('agy-maga-settings-trigger')?.click?.();
        }
        return;
      default:
        return;
    }
  }

  function handleDismissClick() {
    const vm = getLastViewModel?.();
    if (!vm || !vm.canDismiss) return;
    const cid = getActiveRouteCid();
    if (!cid) return;
    if (vm.dismissTarget === 'resume') {
      resumeController?.dismissResume?.(cid, vm.dismissPayload ?? null);
    } else if (vm.dismissTarget === 'review') {
      reviewController?.dismissProposal?.(cid, vm.dismissPayload || null);
    } else if (vm.dismissTarget === 'compact') {
      compactController?.dismissCompact?.(cid, vm.dismissPayload || null, { persist: true });
    } else if (vm.dismissTarget === 'verify_land') {
      verifyLandController?.dismiss?.(cid);
    }
    const pillChanged = syncPill?.();
    if (pillChanged) onPillVisualChange?.();
  }

  function dispose() {
    boostUiByCid.clear();
  }

  return {
    getBoostUiState,
    handleMenuDelegatedClick,
    handleDismissClick,
    dispose,
  };
}
