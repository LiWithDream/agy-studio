import { renderFilterChipsView } from './sidebar-view.mjs';
import { STORAGE_KEYS, renderConnectionNoticeBar, writeStoredPref } from './mobile-enhancements.mjs';
import { syncDetailConnection } from './timeline-view.mjs';
import { formatPresetBadge, isSafeNonTurboPreset, normalizeWsStatus, syncEngineBadgeEl } from './ui-helpers.mjs';

export function renderTopStatus({
  isCodex, codexCtrl, ensureWorkspaceShell, applyLayoutAttrs, state, alertManager, handleUnpairDevice,
  tapSession, syncComposerControls, onRelogin,
}) {
  if (isCodex()) return codexCtrl.renderTopStatus();
  const refs = ensureWorkspaceShell();
  applyLayoutAttrs();
  if (refs.brandTitle) refs.brandTitle.textContent = 'AGY Studio';
  for (const b of [refs.engineBadge, refs.detailEngineBadge]) syncEngineBadgeEl(b, 'agy', state.codex.cdpAvailability === 'ready');

  const wsInfo = normalizeWsStatus(state.wsStatus, state.wsDetail);
  refs.brandDot.setAttribute('data-state', state.wsStatus);
  syncDetailConnection(refs, state.wsStatus, state.hostAttached);
  refs.wsPill.setAttribute('data-tone', wsInfo.tone);
  refs.wsPill.setAttribute('data-state', state.wsStatus);
  refs.wsPill.textContent =
    state.wsStatus === 'connected' && state.wsRttMs > 0 ? `${wsInfo.label} · ${state.wsRttMs}ms` : wsInfo.label;

  refs.hostPill.setAttribute('data-tone', state.hostAttached ? 'ok' : 'warn');
  refs.hostPill.setAttribute('data-connected', state.hostAttached && state.wsStatus === 'connected' ? 'true' : 'false');
  refs.hostPill.textContent = state.hostAttached ? 'CDP' : '只读离线';
  refs.hostPill.title = state.hostAttached ? `CDP 实时 (${state.source || 'cdp'})` : '宿主离线 · 磁盘只读';

  const presetInfo = formatPresetBadge(state.globalPreset);
  const isSafePreset = isSafeNonTurboPreset(state.globalPreset);
  refs.presetPill.setAttribute('data-tone', presetInfo.tone);
  refs.presetPill.setAttribute('data-safe', isSafePreset ? 'true' : 'false');
  refs.presetPill.textContent = Number(state.globalPreset) === 3 ? 'TURBO' : presetInfo.label;
  refs.presetPill.title = `本机权限策略：${presetInfo.label}`;

  const devName = state.identity?.deviceName || '已配对设备';
  const role = state.identity?.role || 'observe';
  refs.devicePill.textContent = `${devName} (${role})`;

  renderConnectionNoticeBar(refs.noticeBar, {
    state,
    alertManager,
    onRepair: () => handleUnpairDevice(),
    onReconnect: () => tapSession.getWsClient()?.reconnectNow?.(),
    onRelogin,
  });
  syncComposerControls();
}

export function renderFilterChips(actions) {
  const {
    isCodex, codexCtrl, ensureWorkspaceShell, state, alertManager, tapSession,
    getResolvedLayoutMode, renderSidebarList, syncActiveCustomTheme, renderStudioPanels,
  } = actions;
  if (isCodex()) return codexCtrl.renderFilterChips();
  renderFilterChipsView({
    state,
    refs: ensureWorkspaceShell(),
    resolvedLayoutMode: getResolvedLayoutMode(),
    unreadIds: new Set(alertManager.getUnreadIds()),
    onSelectFilter: (id) => {
      state.filter = id;
      renderFilterChips(actions);
      renderSidebarList();
    },
    onSelectGroupBy: (id) => {
      state.sidebarGroupBy = id;
      writeStoredPref(STORAGE_KEYS.sidebarGroupBy, id);
      syncActiveCustomTheme();
      renderFilterChips(actions);
      renderSidebarList();
    },
    onToggleSubagents: () => {
      state.includeSubagents = !state.includeSubagents;
      renderFilterChips(actions);
      renderSidebarList();
      const ws = tapSession.getWsClient();
      if (ws) {
        ws.refreshList(state.includeSubagents).then(tapSession.applyConvoListResult).catch(() => {});
      }
    },
    onSelectProject: (nextPid) => {
      state.selectedProjectId = nextPid || '';
      renderStudioPanels();
      renderFilterChips(actions);
      renderSidebarList();
    },
  });
}
