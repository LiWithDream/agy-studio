/**
 * AGY Studio Remote PWA — App State Factory & Unpair Reset
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { defaultDeviceName } from './crypto-store.mjs';
import {
  STORAGE_KEYS,
  defaultOverviewCollapsed,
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
  readInitialWallpaperPrefs,
  readLiquidGlassLevel,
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
    customThemes: initialCustomThemes,
    activeCustomThemeId: initialActiveCustomThemeId,
    sidebarCollapsed: readStoredPref(STORAGE_KEYS.sidebarCollapsed, 'false') === 'true',
    overviewCollapsed:
      storedOverviewCol === 'true' || storedOverviewCol === 'false'
        ? storedOverviewCol === 'true'
        : defaultOverviewCollapsed(),
    sidebarGroupBy: storedGroupBy === 'project' || storedGroupBy === 'recent' ? storedGroupBy : 'auto',
    composerFooterVis: loadComposerFooterVis(),
    pinnedCollapsed: false,
    collapsedProjects: readStoredJsonSet(STORAGE_KEYS.collapsedProjects),
    expandedProjectGroups: new Set(),
    loadingOlderCid: '',
    draftText: '',
    draftMedia: [],
    draftMediaByCid: new Map(),
    draftIdempotencyKey: createIdempotencyKey(),
    turboWriteConfirmed: false,
    turboConfirmedCids: new Set(),
    newChatTurboDefault: false,
    pendingApproveKeys: new Map(),
    pendingResumeKeys: new Map(),
    cancelConfirmArmedCid: '',
    studioOverview: null,
    inboxOpen: false,
    inboxFilter: 'all',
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
  };
}

export function resetAppStateForUnpair(state, { alertManager, resetCancelConfirm, setActionNotice }) {
  state.identity = null;
  state.conversations = [];
  state.snapshots.clear();
  state.streams.clear();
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
  state.inboxOpen = false;
  state.inboxFilter = 'all';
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
}
