/**
 * AGY Studio Remote PWA — Mobile Enhancements Facade
 * Re-exports appearance prefs, alerts/keep-alive, and modals/sheets helpers.
 * Note: createMoreMenuController lives in ./more-menu.mjs (which imports from this facade).
 */
export { bindNativeAndroidBridge, parseFocusTarget, syncNativeWatcherBinding } from './native-bridge.mjs';
export { DEFAULT_PALETTE_ID, getPaletteMeta, normalizePaletteId, THEME_PALETTES } from './theme-palettes.mjs';
export {
  STORAGE_KEYS,
  applyLiquidGlassPref,
  applyNativeThemeSync,
  applyPalettePref,
  applyThemePref,
  bindLiquidGlassMediaListener,
  bindViewportHeightSync,
  defaultOverviewCollapsed,
  isLiquidGlassSupported,
  isReducedTransparencyEnabled,
  layoutButtonLabel,
  loadAgyBusySendByCid,
  loadAgyBusySendMode,
  loadComposerFooterVis,
  loadNewChatTurboDefault,
  loadTurboConfirmedCids,
  mergeStepsByIdx,
  normalizeAgyBusySendMode,
  readInitialAppearancePrefs,
  readLiquidGlassPref,
  readStoredJsonSet,
  readStoredPref,
  resolveAgyBusySendMode,
  saveAgyBusySendForCid,
  saveAgyBusySendMode,
  saveComposerFooterVis,
  saveNewChatTurboDefault,
  saveTurboConfirmedCid,
  themeButtonLabel,
  writeStoredJsonSet,
  writeStoredPref,
} from './mobile-appearance.mjs';
export {
  buildKeepAliveState,
  createAlertManager,
  formatAlertNotificationContent,
  navigateToReauth,
  renderConnectionNoticeBar,
  resolveKeepAliveFocusTarget,
  triggerGuardedAuthReload,
} from './mobile-alerts.mjs';
export {
  collectEngineDraftIds,
  createMobileHistoryController,
  createNewChatController,
  createOpusGateActions,
  formatWriteError,
  listDraftConversationIds,
  loadConversationDraft,
  renderNewChatModal,
  renderSlashCommandBar,
  saveConversationDraft,
  syncTurboConfirmBar,
} from './mobile-sheets.mjs';
