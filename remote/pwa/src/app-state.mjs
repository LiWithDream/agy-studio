/**
 * AGY Studio Remote PWA — App State Factory & Unpair Reset
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { createInitialCodexState, loadStoredEngine } from './codex-controller.mjs';
import { defaultDeviceName } from './crypto-store.mjs';
import { agyInboxFilter, codexInboxFilter } from './inbox-filters.mjs';
import { loadPinnedProjects } from './project-pins.mjs';
import {
  STORAGE_KEYS,
  defaultOverviewCollapsed,
  loadAgyBusySendByCid,
  loadAgyBusySendMode,
  loadComposerFooterVis,
  readInitialAppearancePrefs,
  readStoredJsonSet,
  readStoredPref,
  saveNewChatTurboDefault,
  saveTurboConfirmedCid,
} from './mobile-enhancements.mjs';
import { createInitialViewerState } from './viewer-drawer.mjs';
import {
  readActiveCustomThemeId,
  readCustomThemes,
  readInitialAppearanceTuning,
  readInitialBrightnessPrefs,
  readInitialWallpaperPrefs,
  readLiquidGlassLevel,
  readMaxAttachments,
} from './wallpaper.mjs';
import { createIdempotencyKey } from './ws-client.mjs';

export function createInitialAppState() {
  const storedLayoutPref = readStoredPref(STORAGE_KEYS.layoutPref, 'auto');
  const initialLayoutPref =
    storedLayoutPref === 'desktop' || storedLayoutPref === 'mobile' ? storedLayoutPref : 'auto';
  const { themePref: initialThemePref, palettePref: initialPalettePref, liquidGlassPref: initialLiquidGlassPref } =
    readInitialAppearancePrefs();
  const {
    wallpaperId: initialWallpaperId,
    wallpaperTone: initialWallpaperTone,
    wallpaperOpacity: initialWallpaperOpacity,
    wallpaperCustomUrl: initialWallpaperCustomUrl,
  } = readInitialWallpaperPrefs();
  const {
    projectGapPx: initialProjectGapPx,
    wallpaperBlurPx: initialWallpaperBlurPx,
    cardRadiusPx: initialCardRadiusPx,
    surfaceAlpha: initialSurfaceAlpha,
  } = readInitialAppearanceTuning();
  const initialCustomThemes = readCustomThemes();
  const initialActiveCustomThemeId = readActiveCustomThemeId(initialCustomThemes);
  const storedGroupBy = readStoredPref(STORAGE_KEYS.sidebarGroupBy, 'auto');
  const storedOverviewCol = readStoredPref(STORAGE_KEYS.overviewCollapsed, '');

  return {
    identity: null,
    health: null,
    pairingCode: '',
    deviceName: defaultDeviceName(),
    turboAcknowledged: false,
    pairingBusy: false,
    pairingError: '',
    showFullFingerprint: false,
    wsStatus: 'disconnected',
    wsDetail: '',
    wsRttMs: null,
    hostAttached: false,
    source: 'cdp',
    globalPreset: null,
    capabilities: null,
    conversations: [],
    filter: 'all', // all | running | waiting
    includeSubagents: false,
    searchQuery: '',
    selectedId: null,
    snapshots: new Map(), // cascadeId -> snapshot object
    streams: new Map(), // cascadeId -> streaming text string
    snapshotLoading: false,
    snapshotError: '',
    mobileView: 'list', // list | detail
    mobileTab: 'chats', // chats | approvals | overview
    layoutPref: initialLayoutPref, // auto | desktop | mobile
    themePref: initialThemePref, // auto | light | dark
    palettePref: initialPalettePref,
    liquidGlassPref: initialLiquidGlassPref,
    liquidGlassLevel: readLiquidGlassLevel(),
    wallpaperId: initialWallpaperId,
    wallpaperTone: initialWallpaperTone,
    wallpaperOpacity: initialWallpaperOpacity,
    wallpaperCustomUrl: initialWallpaperCustomUrl,
    wallpaperBlurPx: initialWallpaperBlurPx,
    cardRadiusPx: initialCardRadiusPx,
    surfaceAlpha: initialSurfaceAlpha,
    projectGapPx: initialProjectGapPx,
    ...readInitialBrightnessPrefs(),
    customThemes: initialCustomThemes,
    activeCustomThemeId: initialActiveCustomThemeId,
    sidebarCollapsed: readStoredPref(STORAGE_KEYS.sidebarCollapsed, 'false') === 'true',
    overviewCollapsed:
      storedOverviewCol === 'true' || storedOverviewCol === 'false'
        ? storedOverviewCol === 'true'
        : defaultOverviewCollapsed(),
    sidebarGroupBy: storedGroupBy === 'project' || storedGroupBy === 'recent' ? storedGroupBy : 'auto',
    composerFooterVis: loadComposerFooterVis(),
    maxAttachments: readMaxAttachments(),
    pinnedCollapsed: false,
    pinnedProjectIds: loadPinnedProjects('agy'),
    collapsedProjects: readStoredJsonSet(STORAGE_KEYS.collapsedProjects),
    expandedProjectGroups: new Set(),
    tapSidebarCap: null,
    sidebarCap: null,
    lastDesktopCollapsed: new Map(),
    lastDesktopExpanded: new Map(),
    pendingDesktopCollapsed: new Map(),
    pendingDesktopExpanded: new Map(),
    loadingOlderCid: '',
    draftText: '',
    draftMedia: [],
    draftMediaByCid: new Map(),
    draftIdempotencyKey: createIdempotencyKey(),
    turboWriteConfirmed: false,
    turboConfirmedCids: new Set(),
    newChatTurboDefault: false,
    agyBusySendMode: loadAgyBusySendMode(),
    agyBusySendByCid: loadAgyBusySendByCid(),
    queuedMessagesByCid: new Map(),
    pendingApproveKeys: new Map(),
    pendingResumeKeys: new Map(),
    cancelConfirmArmedCid: '',
    studioOverview: null,
    inboxOpen: false,
    inboxFilter: agyInboxFilter.load(),
    inboxData: null,
    inboxLoading: false,
    inboxError: '',
    studioDrawerOpen: false,
    moreMenuOpen: false,
    selectedProjectId: '',
    resumeState: null,
    modelCatalog: null,
    slashCommands: null,
    usageRange: 'day',
    viewer: createInitialViewerState(),
    modelPopoverOpen: false,
    contextPopoverOpen: false,
    showHiddenModels: false,
    modelSelectBusy: false,
    streamStartedAt: 0,
    sendBusy: false,
    cancelBusy: false,
    resumeBusy: false,
    compactBusy: false,
    opusDismissBusy: false,
    approvingHash: '',
    approvingByCid: new Map(),
    actionError: '',
    actionNotice: '',
    swUpdateAvailable: false,
    newChatOpen: false,
    newChatBusy: false,
    newChatProjectId: '',
    newChatPrompt: '',
    newChatTurboConfirmed: false,
    newChatError: '',
    // Don't paint the cached Codex workspace until this gateway confirms CDP.
    activeEngine: 'agy',
    restoreCodex: loadStoredEngine() === 'codex',
    codex: createInitialCodexState(),
  };
}

export function resetAppStateForUnpair(state, { alertManager, resetCancelConfirm, setActionNotice, onResetCodex = null }) {
  state.identity = null;
  state.activeEngine = 'agy';
  state.restoreCodex = false;
  state.conversations = [];
  state.snapshots.clear();
  state.streams.clear();
  state.queuedMessagesByCid?.clear?.();
  state.selectedId = null;
  state.mobileView = 'list';
  state.mobileTab = 'chats';
  state.turboAcknowledged = false;
  state.turboWriteConfirmed = false;
  state.turboConfirmedCids = new Set();
  state.newChatTurboDefault = false;
  saveTurboConfirmedCid(null, '', false);
  saveNewChatTurboDefault(null, false);
  state.draftMedia = [];
  state.draftMediaByCid.clear();
  state.loadingOlderCid = '';
  state.draftIdempotencyKey = createIdempotencyKey();
  state.pendingApproveKeys.clear();
  state.pendingResumeKeys.clear();
  state.approvingByCid.clear();
  state.approvingHash = '';
  state.studioOverview = null;
  state.tapSidebarCap = null;
  state.sidebarCap = null;
  state.lastDesktopCollapsed.clear();
  state.lastDesktopExpanded.clear();
  state.pendingDesktopCollapsed.clear();
  state.pendingDesktopExpanded.clear();
  state.inboxOpen = false;
  state.inboxFilter = agyInboxFilter.save('all');
  codexInboxFilter.save('all');
  state.inboxData = null;
  state.inboxLoading = false;
  state.inboxError = '';
  state.studioDrawerOpen = false;
  state.selectedProjectId = '';
  state.resumeState = null;
  state.modelCatalog = null;
  state.slashCommands = null;
  state.viewer = createInitialViewerState();
  state.modelPopoverOpen = false;
  state.contextPopoverOpen = false;
  state.newChatOpen = false;
  state.newChatBusy = false;
  state.newChatTurboConfirmed = false;
  alertManager.reset();
  state.showHiddenModels = false;
  state.modelSelectBusy = false;
  state.streamStartedAt = 0;
  setActionNotice('');
  resetCancelConfirm();
  onResetCodex?.();
}
