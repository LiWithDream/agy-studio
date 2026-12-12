/**
 * AGY Studio Remote PWA — More / Settings Menu Controller
 * Manages settings navigation state, theme/palette/glass/wallpaper bindings,
 * native keep-alive/update actions, and layout switching.
 */
import {
  DEFAULT_PALETTE_ID,
  getPaletteMeta,
  normalizePaletteId,
  THEME_PALETTES,
} from './theme-palettes.mjs';
import {
  checkNativeAppUpdate,
  getNativeAppBrightness,
  getNativeAppVersion,
  isNativeAndroidApp,
  isNativeKeepAliveEnabled,
  openNativeDownloads,
  openNativeSettingsDialog,
  setNativeKeepAliveEnabled,
  supportsNativeAppBrightness,
  supportsNativeDownloads,
  syncNativeAppTheme,
  updateNativeKeepAliveState,
} from './native-bridge.mjs';
import {
  applyBrightnessPrefs,
  formatBrightnessDelta,
  normalizeBrightnessDarkOnly,
  normalizeBrightnessDelta,
  normalizeBrightnessFixed,
  normalizeBrightnessMode,
  normalizeMaxAttachments,
  writeBrightnessPrefs,
} from './wallpaper.mjs';
import {
  applyLiquidGlassPref,
  applyThemePref,
  buildKeepAliveState,
  navigateToReauth,
  readLiquidGlassPref,
  saveComposerFooterVis,
} from './mobile-enhancements.mjs';

export function createMoreMenuController({
  state, getMenuEl, getWsClient, renderMenu, formatPresetBadge, layoutButtonLabel,
  activeEngine = null, codexStatus = null, onSelectEngine = null, onCheckCodex = null,
  themeButtonLabel = null, writeThemePref = null, writePalettePref = null,
  writeLiquidGlassPref = null, onSelectGlassLevel = null,
  onApplyThemePack = null, onApplyCustomTheme = null, onSaveCustomTheme = null, onDeleteCustomTheme = null,
  onOpenAppearanceSection = null, onThemeConfigEdited = null,
  onSelectWallpaper = null, onSelectWallpaperTone = null, onSelectWallpaperOpacity = null,
  onSelectWallpaperBlur = null, onSelectCardRadius = null, onSelectSurfaceAlpha = null,
  onPickCustomWallpaper = null, onSelectProjectGap = null, onSelectMaxAttachments = null,
  getLayoutMode = null, onToggleDesktopOverview = null, onToggleSidebarGroupBy = null,
  onToggleNewChatTurboDefault = null, codexDefaultPermMode = null, onSelectCodexDefaultPermMode = null,
  codexBusySendMode = null, onSelectCodexBusySendMode = null, agyBusySendMode = null, onSelectAgyBusySendMode = null, codexShowThinking = null, onToggleCodexShowThinking = null, alertManager, setActionNotice,
  writeLayoutPref, applyLayoutAttrs, renderSidebarList, renderStudioPanels,
  syncComposerControls = null, refreshAllData, refreshStudioOverview = null, handleUnpairDevice,
}) {
  let activeSection = '';
  let appearanceRev = 0;
  function render() {
    if (!state.moreMenuOpen) activeSection = '';
    const rttSuffix = state.wsStatus === 'connected' && state.wsRttMs > 0 ? ` · ${state.wsRttMs}ms` : '';
    const rawEngine = typeof activeEngine === 'function' ? activeEngine() : activeEngine;
    const engine = rawEngine === 'codex' || (!rawEngine && state.activeEngine === 'codex') ? 'codex' : 'agy';
    const rawCodexStatus = typeof codexStatus === 'function' ? codexStatus() : codexStatus;
    const codexStateStr = String(rawCodexStatus ?? state.codex?.status ?? 'stopped');
    const codexReady = codexStateStr === 'ready' || codexStateStr === 'running' || codexStateStr === 'connected';
    const codexAttached = state.codex && 'hostAttached' in state.codex ? Boolean(state.codex.hostAttached) : codexReady;
    const codexPort = state.codex?.cdpPort || 0;
    const baseHostLine =
      engine === 'codex'
        ? state.wsStatus === 'connected' && codexAttached
          ? codexPort
            ? `Codex 桌面 CDP 在线 (${codexPort})`
            : 'Codex 桌面 CDP 在线'
          : 'Codex 桌面未连接 · 只读'
        : state.hostAttached
          ? `AGY 桌面 CDP 在线 (${state.source || 'cdp'})`
          : '宿主离线 · 只读';
    const heroOnline =
      engine === 'codex'
        ? Boolean(codexAttached && state.wsStatus === 'connected')
        : Boolean(state.hostAttached && state.wsStatus === 'connected');
    const nativeMode = isNativeAndroidApp();
    const brightnessSupported = supportsNativeAppBrightness();
    const nativeVer = nativeMode ? getNativeAppVersion() : '';
    const keepAliveOn = nativeMode ? isNativeKeepAliveEnabled() : false;
    const canSwitchTheme = typeof themeButtonLabel === 'function' && typeof writeThemePref === 'function';
    const canSwitchPalette = typeof writePalettePref === 'function';
    const canSwitchLiquidGlass = typeof writeLiquidGlassPref === 'function';
    const glassState = applyLiquidGlassPref(
      typeof state.liquidGlassPref === 'boolean' ? state.liquidGlassPref : undefined
    );
    const currentPalette = normalizePaletteId(state.palettePref || DEFAULT_PALETTE_ID);
    const darkMql =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const isDarkTheme = state.themePref === 'dark' || (state.themePref !== 'light' && Boolean(darkMql?.matches));
    const isDesktopMode = typeof getLayoutMode === 'function' && getLayoutMode() === 'desktop';
    const rawPerm = typeof codexDefaultPermMode === 'function' ? codexDefaultPermMode() : codexDefaultPermMode;
    const resolvedPerm = (rawPerm ?? state.codex?.defaultPermissionMode) === 'full-access' ? 'full-access' : 'approval';
    const rawBusy = typeof codexBusySendMode === 'function' ? codexBusySendMode() : codexBusySendMode;
    const resolvedBusy = (rawBusy ?? state.codex?.busySendMode) === 'steer' ? 'steer' : 'queue';
    const rawAgyBusy = typeof agyBusySendMode === 'function' ? agyBusySendMode() : agyBusySendMode;
    const resolvedAgyBusy = (rawAgyBusy ?? state.agyBusySendMode) === 'steer' ? 'steer' : 'queue';
    const rawShowThink = typeof codexShowThinking === 'function' ? codexShowThinking() : codexShowThinking;
    const resolvedShowThink = rawShowThink !== null && rawShowThink !== undefined ? Boolean(rawShowThink) : Boolean(state.codex?.showThinking);
    const wrapRev = (fn, syncNative = false) =>
      typeof fn === 'function'
        ? (v) => {
            fn(v);
            if (syncNative && nativeMode) syncNativeAppTheme(state.themePref || 'auto', normalizePaletteId(state.palettePref));
            appearanceRev += 1;
            render();
          }
        : null;
    const applyThemeSel = (next) => {
      state.themePref = next;
      writeThemePref(next);
      applyThemePref(next, currentPalette);
      if (nativeMode) syncNativeAppTheme(next, currentPalette);
      if (brightnessSupported) applyBrightnessPrefs(state, next);
      onThemeConfigEdited?.();
      render();
      setActionNotice(`已切换${themeButtonLabel(next)}`);
    };
    const nativeBrightnessSnap = brightnessSupported && activeSection === 'appearance' ? getNativeAppBrightness() : null;
    const systemBrightnessPct =
      nativeBrightnessSnap && Number.isFinite(Number(nativeBrightnessSnap.systemPct))
        ? Number(nativeBrightnessSnap.systemPct)
        : -1;
    const passFn = (fn, map = fn) => (typeof fn === 'function' ? map : null);
    renderMenu(getMenuEl(), {
      open: state.moreMenuOpen,
      section: activeSection,
      onSelectSection: (nextSection) => {
        activeSection = nextSection || '';
        if (['appearance', 'wallpaper', 'palette', 'composerFooter'].includes(activeSection) && onOpenAppearanceSection?.()) appearanceRev += 1;
        render();
      },
      onClose: () => { state.moreMenuOpen = false; activeSection = ''; render(); },
      hostLine: `${baseHostLine}${rttSuffix}`,
      hostOnline: heroOnline,
      activeEngine: engine,
      codexAvailability: state.wsStatus === 'connected' ? state.codex?.cdpAvailability || (codexAttached ? 'ready' : 'unknown') : 'disconnected',
      onCheckCodex,
      onSelectEngine: passFn(onSelectEngine, (nextEng) => onSelectEngine(nextEng)),
      codexDefaultPermMode: resolvedPerm,
      onSelectCodexDefaultPermMode: passFn(onSelectCodexDefaultPermMode, (m) => { onSelectCodexDefaultPermMode(m); render(); }),
      codexBusySendMode: resolvedBusy,
      onSelectCodexBusySendMode: passFn(onSelectCodexBusySendMode, (m) => { onSelectCodexBusySendMode(m); render(); }),
      agyBusySendMode: resolvedAgyBusy,
      onSelectAgyBusySendMode: passFn(onSelectAgyBusySendMode, (m) => { onSelectAgyBusySendMode(m); render(); }),
      codexShowThinking: resolvedShowThink,
      onToggleCodexShowThinking: passFn(onToggleCodexShowThinking, () => { onToggleCodexShowThinking(); render(); }),
      deviceLine: state.identity?.deviceName || '',
      role: state.identity?.role || 'observe',
      presetLabel: engine === 'codex' ? (state.codex?.account?.planType ? `CODEX · ${String(state.codex.account.planType).toUpperCase()}` : 'CODEX') : formatPresetBadge(state.globalPreset).label,
      newChatTurboEnabled: Boolean(state.newChatTurboDefault),
      alertsEnabled: typeof alertManager.isEnabled === 'function' ? alertManager.isEnabled() : true,
      keepAliveEnabled: keepAliveOn,
      listStyle: state.sidebarGroupBy || 'auto',
      listStyleLabel: passFn(onToggleSidebarGroupBy)
        ? state.sidebarGroupBy === 'auto'
          ? `列表风格: 跟随桌面 (${state.studioOverview?.studioPrefs?.desktopSidebarListStyle === 'flat' ? '平铺' : '按项目'})`
          : state.sidebarGroupBy === 'project' ? '列表风格: 按项目 (官方)' : '列表风格: 平铺'
        : '',
      newChatTurboLabel: engine !== 'codex' && typeof onToggleNewChatTurboDefault === 'function' ? (state.newChatTurboDefault ? '新会话默认确认 TURBO: 开启' : '新会话默认确认 TURBO: 关闭') : '',
      themePref: state.themePref || 'auto',
      themeLabel: canSwitchTheme ? themeButtonLabel(state.themePref || 'auto') : '',
      paletteId: currentPalette,
      paletteLabel: canSwitchPalette ? getPaletteMeta(currentPalette).name : '',
      palettePresets: canSwitchPalette ? THEME_PALETTES : [],
      liquidGlassWanted: canSwitchLiquidGlass ? glassState.wanted : null, liquidGlassEffective: canSwitchLiquidGlass ? glassState.on : null,
      liquidGlassFallback: canSwitchLiquidGlass ? Boolean(glassState.wanted && !glassState.on) : false,
      liquidGlassLevel: state.liquidGlassLevel || 'medium',
      onSelectGlassLevel: passFn(onSelectGlassLevel, (lvl) => { onSelectGlassLevel(lvl); render(); }),
      wallpaperId: state.wallpaperId || 'none',
      wallpaperTone: state.wallpaperTone || 'balanced',
      wallpaperOpacity: Number.isFinite(Number(state.wallpaperOpacity)) ? Number(state.wallpaperOpacity) : 82,
      wallpaperBlurPx: Number.isFinite(Number(state.wallpaperBlurPx)) ? Number(state.wallpaperBlurPx) : 0,
      cardRadiusPx: Number.isFinite(Number(state.cardRadiusPx)) ? Number(state.cardRadiusPx) : 18,
      surfaceAlpha: Number.isFinite(Number(state.surfaceAlpha)) ? Number(state.surfaceAlpha) : 64,
      wallpaperCustomUrl: state.wallpaperCustomUrl || '',
      projectGapPx: Number.isFinite(Number(state.projectGapPx)) ? Number(state.projectGapPx) : 6,
      brightnessMode: normalizeBrightnessMode(state.brightnessMode),
      brightnessDelta: normalizeBrightnessDelta(state.brightnessDelta),
      brightnessFixed: normalizeBrightnessFixed(state.brightnessFixed),
      brightnessDarkOnly: normalizeBrightnessDarkOnly(state.brightnessDarkOnly),
      systemBrightnessPct,
      systemBrightnessAutomatic: nativeBrightnessSnap?.systemAutomatic === true,
      onSelectBrightnessMode: brightnessSupported
        ? (nextMode) => {
            const norm = normalizeBrightnessMode(nextMode);
            if (normalizeBrightnessMode(state.brightnessMode) === norm) return;
            state.brightnessMode = norm;
            writeBrightnessPrefs({ brightnessMode: norm });
            applyBrightnessPrefs(state, state.themePref || 'auto');
            onThemeConfigEdited?.();
            appearanceRev += 1;
            render();
            const msg =
              norm === 'delta'
                ? `App 亮度：跟随系统 ${formatBrightnessDelta(state.brightnessDelta)}`
                : norm === 'fixed'
                  ? `App 亮度：固定 ${normalizeBrightnessFixed(state.brightnessFixed)}%`
                  : 'App 亮度：跟随系统';
            setActionNotice(msg);
          }
        : null,
      onSelectBrightnessDelta: brightnessSupported
        ? (nextDelta, { commit = true } = {}) => {
            const norm = normalizeBrightnessDelta(nextDelta);
            state.brightnessDelta = norm;
            applyBrightnessPrefs(state, state.themePref || 'auto');
            if (commit) {
              writeBrightnessPrefs({ brightnessDelta: norm });
              onThemeConfigEdited?.();
            }
          }
        : null,
      onSelectBrightnessFixed: brightnessSupported
        ? (nextFixed, { commit = true } = {}) => {
            const norm = normalizeBrightnessFixed(nextFixed);
            state.brightnessFixed = norm;
            applyBrightnessPrefs(state, state.themePref || 'auto');
            if (commit) {
              writeBrightnessPrefs({ brightnessFixed: norm });
              onThemeConfigEdited?.();
            }
          }
        : null,
      onToggleBrightnessDarkOnly: brightnessSupported
        ? () => {
            const next = !normalizeBrightnessDarkOnly(state.brightnessDarkOnly);
            state.brightnessDarkOnly = next;
            writeBrightnessPrefs({ brightnessDarkOnly: next });
            applyBrightnessPrefs(state, state.themePref || 'auto');
            onThemeConfigEdited?.();
            appearanceRev += 1;
            render();
            setActionNotice(next ? 'App 亮度已设为：仅深色主题生效' : 'App 亮度已设为：浅色与深色均生效');
          }
        : null,
      customThemes: Array.isArray(state.customThemes) ? state.customThemes : [],
      activeCustomThemeId: state.activeCustomThemeId || '',
      appearanceRev,
      onApplyThemePack: wrapRev(onApplyThemePack, true),
      onApplyCustomTheme: wrapRev(onApplyCustomTheme, true),
      onSaveCustomTheme: wrapRev(onSaveCustomTheme),
      onDeleteCustomTheme: wrapRev(onDeleteCustomTheme),
      onSelectWallpaper: wrapRev(onSelectWallpaper),
      onSelectWallpaperTone: wrapRev(onSelectWallpaperTone),
      onSelectWallpaperOpacity: passFn(onSelectWallpaperOpacity),
      onSelectWallpaperBlur: passFn(onSelectWallpaperBlur),
      onSelectCardRadius: passFn(onSelectCardRadius),
      onSelectSurfaceAlpha: passFn(onSelectSurfaceAlpha),
      onPickCustomWallpaper: passFn(onPickCustomWallpaper, (file) => Promise.resolve(onPickCustomWallpaper(file)).finally(() => { appearanceRev += 1; render(); })),
      onSelectProjectGap: passFn(onSelectProjectGap),
      isDarkTheme,
      layoutPref: state.layoutPref || 'auto',
      layoutLabel: layoutButtonLabel(state.layoutPref),
      overviewLabel: isDesktopMode
        ? state.overviewCollapsed
          ? '展开概览面板'
          : '收起概览面板'
        : '查看配额与概览',
      alertLabel: alertManager.getAlertLabel(),
      alertProjectLabel: typeof alertManager.getAlertProjectLabel === 'function' ? alertManager.getAlertProjectLabel() : '',
      alertProjectEnabled: typeof alertManager.isIncludeProjectEnabled === 'function' ? alertManager.isIncludeProjectEnabled() : true,
      composerFooterVis: state.composerFooterVis || { context: true, speed: true, quota: true },
      maxAttachments: normalizeMaxAttachments(state.maxAttachments),
      onSelectMaxAttachments: passFn(onSelectMaxAttachments),
      onToggleComposerFooterItem:
        typeof syncComposerControls === 'function'
          ? (key) => {
              if (!key || !['context', 'speed', 'quota'].includes(key)) return;
              const cur = state.composerFooterVis || { context: true, speed: true, quota: true };
              const next = saveComposerFooterVis({ ...cur, [key]: cur[key] === false });
              state.composerFooterVis = next;
              syncComposerControls();
              onThemeConfigEdited?.();
              render();
              const names = { context: '上下文占用', speed: 'Token 速度', quota: '剩余额度' };
              setActionNotice(`${next[key] ? '已显示' : '已隐藏'}输入框底部：${names[key]}`);
            }
          : null,
      nativeVersion: nativeVer,
      keepAliveLabel: nativeMode
        ? keepAliveOn
          ? '后台常驻监听：已开启'
          : '后台常驻监听：已关闭'
        : '',
      updateLabel: nativeMode ? (nativeVer ? `检查 App 更新 (v${nativeVer})` : '检查 App 更新') : '',
      onToggleListStyle:
        typeof onToggleSidebarGroupBy === 'function'
          ? () => {
              onToggleSidebarGroupBy();
              onThemeConfigEdited?.();
              render();
            }
          : null,
      onToggleNewChatTurboDefault:
        typeof onToggleNewChatTurboDefault === 'function'
          ? () => {
              onToggleNewChatTurboDefault();
              render();
            }
          : null,
      onReconnectNow:
        state.wsStatus !== 'connected'
          ? () => {
              state.moreMenuOpen = false;
              render();
              if (state.wsStatus === 'auth_expired') {
                navigateToReauth();
              } else {
                getWsClient?.()?.reconnectNow?.();
              }
            }
          : null,
      onToggleKeepAlive: nativeMode
        ? () => {
            const want = !isNativeKeepAliveEnabled();
            const actual = setNativeKeepAliveEnabled(want);
            if (actual) {
              updateNativeKeepAliveState(buildKeepAliveState(state, { unreadIds: alertManager?.getUnreadIds?.() || [] }));
            }
            render();
            if (want && !actual) {
              setActionNotice('系统当前限制开启后台常驻监听，请检查电池优化设置');
            } else {
              setActionNotice(actual ? '已开启后台常驻监听（通知栏可查看状态）' : '已关闭后台常驻监听');
            }
          }
        : null,
      onCheckForUpdate: nativeMode
        ? () => {
            state.moreMenuOpen = false;
            render();
            checkNativeAppUpdate(false);
          }
        : null,
      onToggleAlerts: () => {
        const next = alertManager.toggleAlerts();
        render();
        setActionNotice(next ? '已开启完成与审批提醒' : '已关闭完成与审批提醒');
      },
      onToggleAlertProject:
        typeof alertManager.toggleIncludeProject === 'function'
          ? () => {
              const next = alertManager.toggleIncludeProject();
              render();
              setActionNotice(next ? '通知已开启显示项目名' : '通知已关闭显示项目名');
            }
          : null,
      onSelectTheme: canSwitchTheme
        ? (nextMode) => {
            const next = nextMode === 'light' || nextMode === 'dark' ? nextMode : 'auto';
            if (state.themePref !== next) applyThemeSel(next);
          }
        : null,
      onCycleTheme: canSwitchTheme
        ? () => {
            const order = ['auto', 'light', 'dark'];
            const cur = order.includes(state.themePref) ? state.themePref : 'auto';
            applyThemeSel(order[(order.indexOf(cur) + 1) % order.length]);
          }
        : null,
      onToggleLiquidGlass: canSwitchLiquidGlass
        ? () => {
            const nextWanted = !(typeof state.liquidGlassPref === 'boolean' ? state.liquidGlassPref : readLiquidGlassPref());
            state.liquidGlassPref = nextWanted;
            writeLiquidGlassPref(nextWanted);
            const applied = applyLiquidGlassPref(nextWanted);
            onThemeConfigEdited?.();
            render();
            if (nextWanted && !applied.on) {
              setActionNotice('当前设备不支持模糊或已开启「降低透明度」，已按关闭显示');
            } else {
              setActionNotice(nextWanted ? '已开启液态玻璃效果' : '已关闭液态玻璃效果');
            }
          }
        : null,
      onSelectPalette: canSwitchPalette
        ? (paletteId) => {
            const next = normalizePaletteId(paletteId);
            state.palettePref = next;
            writePalettePref(next);
            applyThemePref(state.themePref || 'auto', next);
            if (nativeMode) syncNativeAppTheme(state.themePref || 'auto', next);
            onThemeConfigEdited?.();
            render();
            setActionNotice(`已切换配色：${getPaletteMeta(next).name}`);
          }
        : null,
      onCycleLayout: () => {
        const order = ['auto', 'desktop', 'mobile'];
        const next = order[(order.indexOf(state.layoutPref) + 1) % order.length];
        state.layoutPref = next;
        writeLayoutPref(next);
        onThemeConfigEdited?.();
        state.moreMenuOpen = false;
        applyLayoutAttrs();
        renderSidebarList();
      },
      onOpenOverview: () => {
        state.moreMenuOpen = false;
        if (typeof getLayoutMode === 'function' && getLayoutMode() === 'desktop' && typeof onToggleDesktopOverview === 'function') {
          onToggleDesktopOverview();
          render();
          return;
        }
        state.mobileTab = 'overview';
        state.mobileView = 'list';
        applyLayoutAttrs();
        renderStudioPanels();
        if (state.activeEngine !== 'codex') refreshStudioOverview?.(state.selectedId, { force: true });
      },
      onRefreshAll: () => {
        state.moreMenuOpen = false;
        render();
        refreshAllData();
      },
      onOpenDownloads: nativeMode && supportsNativeDownloads()
        ? () => {
            if (!openNativeDownloads()) { setActionNotice('暂时无法打开下载管理'); return; }
            state.moreMenuOpen = false;
            render();
          }
        : null,
      onOpenNativeSettings: isNativeAndroidApp()
        ? () => {
            state.moreMenuOpen = false;
            render();
            openNativeSettingsDialog();
          }
        : null,
      onUnpair: () => handleUnpairDevice(),
    });
  }
  return { render };
}
