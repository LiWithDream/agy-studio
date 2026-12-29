import {
  bindEvent, hasAttr, ATTR_AGY_PERF, ATTR_AGY_PLATFORM, dropAttr, elementById, nearest, pageElement, pageElements, unbindEvent, writeAttr,
  ATTR_AG_CJK_SCALE, ATTR_AG_UX_LANG, ATTR_ARIA_EXPANDED, SEL_SETTINGS_SIDEBAR,
} from './core/dom.mjs';
import { getActiveRouteCid, hasDocument, hasWindow, isArray, isRecord, summariesOf, summaryGet, trimText } from './core/env.mjs';
import { AGENT_ENTRY_CSS } from '../vendor/agy-capsule/agent_entry.mjs';
import { createDomFlagsFeature } from './core/dom-flags.mjs';
import { CAPSULE_LABELS } from '../studio/shared/capsule-labels.mjs';
import { isRemoteCascadeId } from '../studio/shared/context-limit.mjs';
import { DEFAULT_STUDIO_PREFS } from '../studio/shared/prefs-schema.mjs';
import { buildPickerShadowCss, createCapsulePickerRuntime, shortenEffortBadge, shortenModelName } from './modules/capsule-picker.mjs';
import { createFooterUnifiedRuntime } from './modules/footer-unified.mjs';
import { createProjectUsageRuntime } from './modules/project-usage.mjs';
import { createOverviewUsageRuntime } from './modules/overview-usage.mjs';
import { createOpusGatePillRuntime } from './modules/opus-gate-pill.mjs';
import { createAutoCompactRuntime } from './modules/auto-compact.mjs';
import { createAnchorsPillRuntime } from './modules/anchors-pill.mjs';
import { createStepPlanBarRuntime } from './modules/step-plan-bar.mjs';
import { createPlanModeMarkersRuntime } from './modules/plan-mode-markers.mjs';
import { createTurnPhaseFoldRuntime } from './modules/turn-phase-fold.mjs';
import { createVerifyLandSignalRuntime } from './modules/verify-land-signal.mjs';
import { cleanupLegacyRow1Pills, createAutonomyPillRuntime } from './modules/autonomy-pill.mjs';
import { createResumeBannerRuntime } from './modules/resume-banner.mjs';
import { createScrollbarClampRuntime } from './modules/scrollbar-clamp.mjs';
import { createAppearanceRuntime } from './modules/appearance.mjs';
import { createStudioPrefsRuntime } from './modules/studio-prefs.mjs';
import { createStudioSettingsRuntime } from './modules/studio-settings.mjs';
import { createSubagentFooterRuntime } from './modules/subagent-footer.mjs';
import { createCodexLiveCapsuleRuntime } from './modules/codex-live-capsule.mjs';
import { createAutomationPreviewRuntime } from './modules/automation-preview.mjs';
import { createAutomationPillRuntime } from './modules/automation-pill.mjs';
import { EFFORT_BAR_CSS, effortEffects, mountEffortBar, mountOrchestratorSwitch } from '../vendor/agy-capsule/effort_bar.mjs';
import { syncModelPicker } from '../vendor/agy-capsule/model_picker.mjs';
import { motionThemes } from '../vendor/agy-capsule/motion_themes.mjs';
import { createMagaKernel } from './core/kernel.mjs';
import { createDesktopMetrics } from './core/metrics-bus.mjs';
import { createCustomRuntime } from './core/runtime-ctx.mjs';
import { readLiveTrajectoryContext } from './core/trajectory-reader.mjs';
import { createModelApi } from './core/model-api.mjs';
import { createNewChatDefaultsRuntime } from './modules/new-chat-defaults.mjs';
import { createSessionModelLockRuntime } from './modules/session-model-lock.mjs';
import { createColdBootHealRuntime } from './modules/cold-boot-heal.mjs';
import { createStepStreamModule } from './modules/step-stream.mjs';
import { createI18nModule } from './modules/i18n.mjs';
import { createInlineUndoModule } from './modules/inline-undo.mjs';
import { createMetricsQuotaModule } from './modules/metrics-quota.mjs';
import { createSidebarRecentsModule } from './modules/sidebar-recents.mjs';
import { createCustomizationsModule } from './modules/customizations.mjs';
import { createProjectsModule } from './modules/projects/index.mjs';
import { createOverviewPanelModule } from './modules/overview-panel.mjs';
import { createRemoteTapModule } from './modules/remote-tap.mjs';

/* global ctx */

function registerFeatures(rt, desktop, setCodexJobsNotifier, setAutomationNotifier) {
  const { ctx, kernel, platform: detectedPlatform, metricsQuota, overviewPanel } = rt;
  // Compose once from the same assets the picker imports, avoiding a second embedded copy.
  const shadowCss = buildPickerShadowCss({ effortBarCss: EFFORT_BAR_CSS, agentEntryCss: AGENT_ENTRY_CSS });
  const prefs = ctx.studioPrefs || DEFAULT_STUDIO_PREFS;
  let didSetPerfAttr = false;
  if (hasDocument() && document.documentElement) {
    writeAttr(document.documentElement, ATTR_AGY_PLATFORM, detectedPlatform);
    if (detectedPlatform === 'win32' && !hasAttr(document.documentElement, ATTR_AGY_PERF)) {
      document.documentElement.setAttribute('data-agy-perf', 'lite');
      didSetPerfAttr = true;
    }
  }

  const studioPrefs = rt.studioPrefs = createStudioPrefsRuntime({
    desktop: rt, initialPrefs: prefs, effortEffects, cfgMods: rt.MODS, pendingHostSeed: ctx.boot?.pendingHostSeed,
    onQuotaDisplayChange: (mode) => {
      rt.state.quotaDisplayMode = mode;
      metricsQuota.onQuotaDisplayModeChanged();
      overviewPanel.onQuotaDisplayModeChanged();
    },
  });
  const picker = createCapsulePickerRuntime({
    kernel, prefs, studioPrefs, labelsByLang: CAPSULE_LABELS, shadowCss, syncModelPicker, effortEffects, motionThemes,
    shortenModelName, shortenEffortBadge,
  });
  const footer = createFooterUnifiedRuntime({ onTierChange: () => kernel.markDirty(['composer', 'subagent'], true) });
  const usage = createOverviewUsageRuntime({ motionThemes, studioPrefs });
  let autonomyPill = null;
  const onAutonomySignalChange = () => { if (autonomyPill?.sync?.()) { kernel.markDirty('composer', false); } };
  const resumeBanner = createResumeBannerRuntime({ studioPrefs, onStateChange: onAutonomySignalChange });
  const subagentFooter = createSubagentFooterRuntime({
    motionThemes, shortenModelName, shortenEffortBadge, studioPrefs,
    onLayoutChange: () => kernel.markDirty('composer', false),
  });
  const codexLive = createCodexLiveCapsuleRuntime({ onLayoutChange: () => kernel.markDirty('composer', false) });
  let verifyLandSignal = null;
  setCodexJobsNotifier?.(() => {
    codexLive.notifyChanged();
    const activeCid = getActiveRouteCid();
    if (activeCid) void verifyLandSignal?.refreshForCid?.(activeCid, { force: true });
  });
  let automationPill = null;
  const automationPreview = createAutomationPreviewRuntime({
    onOpenChange: () => { automationPill?.write?.(); },
  });
  automationPill = createAutomationPillRuntime({ preview: automationPreview });
  setAutomationNotifier?.(automationPill.notifyChanged);
  const opusGatePill = createOpusGatePillRuntime({
    studioPrefs, openSubagent: subagentFooter.openSubagent, isSubagentOpen: subagentFooter.isSubagentOpen,
    onStateChange: onAutonomySignalChange,
    onManualTrigger: ({ section = 'review' } = {}) => autonomyPill?.openMenu?.({ section }),
  });
  const autoCompact = createAutoCompactRuntime({ compact: metricsQuota, studioPrefs, onStateChange: onAutonomySignalChange });
  const anchorsPill = rt.anchors = createAnchorsPillRuntime({ desktop, studioPrefs, onStateChange: onAutonomySignalChange });
  verifyLandSignal = createVerifyLandSignalRuntime({
    studioPrefs, loadWorktreeBindings: rt.projects?.loadConvWorktreeMap, onStateChange: onAutonomySignalChange,
  });
  const stepPlanBar = createStepPlanBarRuntime({ studioPrefs });
  const planModeMarkers = createPlanModeMarkersRuntime({
    studioPrefs, modelApi: rt.modelApi, onLayoutChange: () => kernel.markDirty('composer', false),
  });
  const turnPhaseFold = createTurnPhaseFoldRuntime({ studioPrefs, planModeMarkers });
  autonomyPill = createAutonomyPillRuntime({
    studioPrefs, motionThemes, resumeController: resumeBanner, reviewController: opusGatePill,
    compactController: autoCompact, handoffController: anchorsPill, verifyLandSignal,
    onPillVisualChange: () => kernel.markDirty('composer', false),
  });
  const scrollbarClamp = createScrollbarClampRuntime(), appearance = createAppearanceRuntime({ studioPrefs });
  const studioSettings = rt.settings = createStudioSettingsRuntime({
    runtime: rt, studioPrefs, appearance, mountEffortBar, mountOrchestratorSwitch, motionThemes, shadowCss,
    labelsByLang: CAPSULE_LABELS,
  });
  const newChatDefaults = createNewChatDefaultsRuntime({ rt, studioPrefs, modelApi: rt.modelApi });
  const sessionModelLock = rt.sessionModelLock = createSessionModelLockRuntime({ rt, studioPrefs, modelApi: rt.modelApi });
  const coldBootHeal = createColdBootHealRuntime({ studioPrefs });
  kernel.register({ id: 'dom-flags', ...createDomFlagsFeature() });

  // Remove any stale legacy Row-1 pill DOM nodes before the first kernel write (hot-reload safety)
  cleanupLegacyRow1Pills();
  kernel.register({
    id: 'capsule-picker', topics: picker.topics, read: picker.read,
    write: (snapshot, plan) => picker.write(snapshot, plan, () => kernel.markDirty('composer', true)),
    dispose: picker.dispose,
  });
  kernel.register({ id: 'subagent-footer', ...subagentFooter });
  kernel.register({ id: 'codex-live-capsule', ...codexLive });
  kernel.register({ id: 'automation-pill', ...automationPill });
  kernel.register({ id: 'automation-preview', topics: [], dispose: automationPreview.dispose });
  kernel.register({ id: 'resume-banner', ...resumeBanner });
  kernel.register({ id: 'opus-gate-pill', ...opusGatePill });
  kernel.register({ id: 'auto-compact', ...autoCompact });
  kernel.register({ id: 'anchors-pill', ...anchorsPill });
  kernel.register({ id: 'verify-land-signal', ...verifyLandSignal });
  kernel.register({
    id: 'step-plan-bar', ...stepPlanBar,
    // The plan bar also requests daemon metrics independently on route changes.
    read: snapshot => stepPlanBar.read(isRemoteCascadeId(snapshot.cid) ? { ...snapshot, cid: '' } : snapshot),
  });
  kernel.register({ id: 'turn-phase-fold', ...turnPhaseFold });
  kernel.register({ id: 'plan-mode-markers', ...planModeMarkers });
  kernel.register({ id: 'autonomy-pill', ...autonomyPill });
  kernel.register({ id: 'scrollbar-clamp', ...scrollbarClamp });
  kernel.register({ id: 'appearance', ...appearance });
  kernel.register({ id: 'footer-unified', ...footer });
  kernel.register({ id: 'overview-usage', ...usage });
  kernel.register({ id: 'project-usage', ...createProjectUsageRuntime({ motionThemes, studioPrefs }) });
  kernel.register({ id: 'studio-settings', ...studioSettings });
  kernel.register({ id: 'new-chat-defaults', ...newChatDefaults });
  kernel.register({ id: 'session-model-lock', ...sessionModelLock });
  kernel.register({ id: 'cold-boot-heal', ...coldBootHeal });
  const offPrefsSync = studioPrefs.subscribe((_, reason) => {
    if (reason === 'base-module' || reason === 'reset-all' || reason === 'import' || reason === 'daemon-hydrate') {
      kernel.markDirty(['all'], true);
    } else if (reason === 'patch') { kernel.markDirty(['sidebar', 'stream', 'prefs'], false); }
  });
  return () => {
    setCodexJobsNotifier?.(null);
    setAutomationNotifier?.(null);
    offPrefsSync();
    studioPrefs.dispose();
    rt.studioPrefs = null;
    if (hasDocument() && document.documentElement) {
      dropAttr(document.documentElement, ATTR_AGY_PLATFORM);
      if (didSetPerfAttr) { document.documentElement.removeAttribute('data-agy-perf'); didSetPerfAttr = false; }
    }
  };
}

function mountDesktop(context) {
  // Clean up a previous installation when upgrading a live tab.
  window.__agClaudeUxDispose?.();
  window.__agyStudio?.dispose?.();
  const rt = createCustomRuntime(context);
  const { FEAT, docRoot, state: rtState, scheduleSync, studioCssReady } = rt;
  const kernel = createMagaKernel({ syncTheme: context.syncPreset, onMutations: (records) => rt.i18n.handleMutations(records) });
  rt.kernel = kernel;
  rtState.hasDomInvalidator = true;
  if (!studioCssReady) {
    console.warn('[AGY Studio] Studio CSS missing or disabled (customCss=false); keeping native Antigravity UI.');
  }
  if (docRoot && rt.origDocLang !== 'zh-CN') { writeAttr(docRoot, 'lang', 'zh-CN'); }
  if (docRoot) {
    writeAttr(docRoot, ATTR_AG_UX_LANG, FEAT.i18n ? 'zh' : 'en');
    writeAttr(docRoot, ATTR_AG_CJK_SCALE, rt.getCjkScale());
  }
  const modelApi = rt.modelApi = createModelApi(rt);
  rt.getExecutorBaseIds = modelApi.getExecutorBaseIds;
  const stepStream = rt.stepStream = createStepStreamModule(rt);
  const i18n = rt.i18n = createI18nModule(rt);
  const inlineUndo = rt.inlineUndo = createInlineUndoModule(rt);
  const metricsQuota = rt.metricsQuota = createMetricsQuotaModule(rt);
  const sidebarRecents = rt.sidebarRecents = createSidebarRecentsModule(rt);
  const customizations = rt.customizations = createCustomizationsModule(rt);
  const projects = rt.projects = createProjectsModule(rt, modelApi);
  const overviewPanel = rt.overviewPanel = createOverviewPanelModule(rt, metricsQuota);
  const remoteTap = createRemoteTapModule(rt, modelApi);

  function syncStepStream() {
    if (rtState.disposed) return;
    rtState.lastSyncTs = Date.now();
    if (!studioCssReady) return;
    stepStream.sync();
    metricsQuota.sync();
    sidebarRecents.syncSidebarEnhancements();
    projects.syncProjectsWorkspace();
    overviewPanel.syncOverviewPanel(false);
  }

  function syncByTopics(topicSetOrArray) {
    if (rtState.disposed) return;
    const topics =
      topicSetOrArray instanceof Set ? topicSetOrArray : new Set(isArray(topicSetOrArray) ? topicSetOrArray : ['all']);
    if (!topics.size || topics.has('all')) { syncStepStream(); return; }
    rtState.lastSyncTs = Date.now();
    if (!studioCssReady) return;
    const isRoute = topics.has('route');
    if (topics.has('stream')) { stepStream.sync(); } else if (topics.has('composer') || topics.has('metrics')) {
      stepStream.syncCustomDomFlags({ composerOnly: true });
    }
    if (topics.has('composer') || topics.has('metrics') || isRoute || topics.has('stream') || topics.has('prefs')) {
      metricsQuota.sync();
    }
    if (topics.has('sidebar') || isRoute) { sidebarRecents.syncSidebarEnhancements(); projects.syncProjectsWorkspace(); }
    if (topics.has('overview') || isRoute) { overviewPanel.syncOverviewPanel(false); }
  }

  function handleImmediateMutation(mutations) {
    if (rtState.disposed || !studioCssReady) return;
    let sawChildList = false;
    const childListTargets = [];
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (m.type === 'attributes') {
        const t = m.target;
        if (!t || !t.getAttribute) continue;
        if (m.attributeName === ATTR_ARIA_EXPANDED) { stepStream.handleAriaExpandedMutation(t); } else if (m.attributeName === 'class') {
          if (!rt.isOwnNode(t) && t.closest && nearest(t, rt.CLASS_WATCH_SEL)) { stepStream.invalidateCachesForNode(t); }
        }
      } else if (m.type === 'childList') {
        if (!rt.isOwnChildListMutation(m)) {
          sawChildList = true;
          if (m.target) { childListTargets.push(m.target); stepStream.invalidateCachesForNode(m.target); }
          if (m.addedNodes && m.addedNodes.length) {
            for (let j = 0; j < m.addedNodes.length; j++) {
              const added = m.addedNodes[j];
              if (added && added.nodeType === 1) { stepStream.reconcileToolGroupButtons(added); }
            }
          }
        }
      }
    }
    /* Synchronously translate & reconcile Settings in the microtask BEFORE Frame 0 paints */
    if (!sawChildList) return;
    const sidebar = pageElement(SEL_SETTINGS_SIDEBAR);
    const root = nearest(sidebar, '[role="dialog"], [data-split-root]') || sidebar?.parentElement;
    if (sidebar !== rt.settingsHost.getSidebarRef() ||
        (root && childListTargets.some((node) => root.contains(node) || node.contains(root)))) {
      if (root && FEAT.i18n) i18n.uxTranslateSubtree(root);
      rt.settingsHost.reconcileSettingsPanel();
    }
  }

  function prepareBody() {
    const staleThemeToggle = elementById('ag-claude-topbar-theme');
    if (staleThemeToggle) staleThemeToggle.remove();
    pageElements('[data-ag-todo-dock], [data-ag-todo-mount]').forEach((el) => el.remove());
    pageElements('[data-ag-todo-primary], [data-ag-todo-merged], [data-ag-todo-empty-wrap], [data-ag-todo-marker-line]')
      .forEach((el) => {
        dropAttr(el, 'data-ag-todo-primary');
        dropAttr(el, 'data-ag-todo-merged');
        dropAttr(el, 'data-ag-todo-empty-wrap');
        dropAttr(el, 'data-ag-todo-marker-line');
      });
    i18n.applyUiI18nState(FEAT.i18n);
  }

  const ATTR_AGY_WINDOW_BLUR = 'data-agy-window-blur';
  const syncWindowBlurAttr = () => {
    if (!hasDocument() || !document.documentElement) return;
    const blurred = Boolean(document.hidden) || (typeof document.hasFocus === 'function' && !document.hasFocus());
    if (blurred) writeAttr(document.documentElement, ATTR_AGY_WINDOW_BLUR, '1');
    else dropAttr(document.documentElement, ATTR_AGY_WINDOW_BLUR);
  };

  let disposeStudio;
  let notifyCodexJobsChanged = null;
  let notifyAutomationChanged = null;
  function dispose() {
    if (rtState.disposed) return;
    rtState.disposed = true;
    if (hasWindow()) {
      unbindEvent(window, 'blur', syncWindowBlurAttr);
      unbindEvent(window, 'focus', syncWindowBlurAttr);
    }
    if (hasDocument()) {
      unbindEvent(document, 'visibilitychange', syncWindowBlurAttr);
      if (document.documentElement) dropAttr(document.documentElement, ATTR_AGY_WINDOW_BLUR);
    }
    notifyCodexJobsChanged = null;
    notifyAutomationChanged = null;
    window.__ag_custom_js_mounted = false;
    rt.metrics.dispose();
    kernel.dispose();
    disposeStudio?.();
    rt.cleanupPendingAsync();
    inlineUndo.dispose();
    sidebarRecents.dispose();
    customizations.dispose();
    projects.dispose();
    overviewPanel.dispose();
    remoteTap.dispose();
    metricsQuota.dispose();
    stepStream.dispose();
    modelApi.dispose();
    i18n.dispose();
    if (window.__t?.dispose === dispose) delete window.__t;
    if (window.__agyStudio?.dispose === dispose) window.__agyStudio = null;
  }

  rt.metrics = createDesktopMetrics(rt);
  window.__agyStudio = Object.freeze({
    get settings() { return rt.settings; }, studioCssReady, version: context.version || 'agy-studio', kernel,
    isUsingKernel: () => !rtState.disposed && kernel.getStats().observerCount === 1,
    dispose, renderMetrics: rt.metrics.render, checkRoute: rt.metrics.checkRoute,
    onCodexJobsChanged: () => notifyCodexJobsChanged?.(),
    onAutomationChanged: () => notifyAutomationChanged?.(),
    ensureMetricsPill: rt.metrics.ensurePill, getState: rt.getState, setModule: rt.setModule,
    setCjkScale: rt.setCjkScale, getExecutorBaseIds: modelApi.getExecutorBaseIds,
    getProjectModelSelector: modelApi.discoverModelSelectorApi,
    getOrchestratorPrefModel: modelApi.getOrchestratorPrefModel,
    triggerConversationCompact: metricsQuota.triggerConversationCompact,
    detectCompactStatus: metricsQuota.detectCompactStatus,
    hasLiveComposerDraft: metricsQuota.hasLiveComposerDraft,
    openConversationFromProject: projects.openConversationFromProject,
    openProject: (id) => projects.openProjectsView(id || null),
    startNewChatInProjectById: projects.startNewChatInProjectById,
    resolveActiveConversationContext: projects.resolveActiveConversationContext,
    launchMilestoneHandoffChat: projects.launchMilestoneHandoffChat,
    showProjectsFloatingNotice: projects.showProjectsFloatingNotice,
    renameConversation(cid, title) {
      const cleanId = trimText(cid), cleanTitle = trimText(title).slice(0, 120);
      if (!cleanId || !cleanTitle) return Promise.resolve(false);
      return sidebarRecents.mutateRecentConversationAnnotation(
        cleanId, { title: cleanTitle }, sidebarRecents.findSidebarBindings()
      );
    },
    archiveConversation(cid, archived = true) {
      const cleanId = trimText(cid);
      if (!cleanId) return Promise.resolve(false);
      return sidebarRecents.mutateRecentConversationAnnotation(
        cleanId, { archived: Boolean(archived) }, sidebarRecents.findSidebarBindings()
      );
    },
    getConversationInfo(cid) {
      const cleanId = trimText(cid);
      if (!cleanId) return { storeReady: false, exists: false, archived: false, title: '', customTitle: '' };
      const bindings = sidebarRecents.findSidebarBindings?.();
      const summaries = summariesOf(bindings?.store?.getState?.());
      if (!isRecord(summaries)) { return { storeReady: false, exists: false, archived: false, title: '', customTitle: '' }; }
      const sum = summaryGet(summaries, cleanId);
      if (!sum) return { storeReady: true, exists: false, archived: false, title: '', customTitle: '' };
      const customTitle = trimText(sum?.annotations?.title), summaryTitle = trimText(sum?.summary);
      return {
        storeReady: true, exists: true, archived: Boolean(sum?.annotations?.archived),
        title: customTitle || summaryTitle, customTitle,
      };
    },
  });
  context.onCleanup?.(dispose);
  try {
    prepareBody();
    if (hasWindow()) {
      bindEvent(window, 'blur', syncWindowBlurAttr);
      bindEvent(window, 'focus', syncWindowBlurAttr);
    }
    if (hasDocument()) bindEvent(document, 'visibilitychange', syncWindowBlurAttr);
    syncWindowBlurAttr();
    kernel.registerImmediateMutationHandler(handleImmediateMutation);
    kernel.register({ id: 'custom-ux', topics: ['stream', 'composer', 'metrics', 'sidebar', 'overview', 'route', 'prefs'], write: ({ topics }) => syncByTopics(topics) });
    if (studioCssReady) {
      disposeStudio = registerFeatures(
        rt,
        window.__agyStudio,
        (fn) => { notifyCodexJobsChanged = fn; },
        (fn) => { notifyAutomationChanged = fn; }
      );
    }
    rt.metrics.start();
    kernel.start();
    if (document.hidden) { syncStepStream(); rt.settingsHost?.reconcileSettingsPanel(); }
    window.__ag_custom_js_mounted = true;
    if (window.__AG_ENABLE_TEST_HOOKS__) {
      window.__t = {
        scheduleSync, syncStepStream: () => kernel.flush(true), dispose,
        readLiveTrajectoryContext, syncMetricsQuota: metricsQuota.sync,
        parseAndSlimMetricsPayload: metricsQuota.parseAndSlimMetricsPayload,
        cacheTierForRate: metricsQuota.cacheTierForRate, detectCompactStatus: metricsQuota.detectCompactStatus,
        triggerConversationCompact: metricsQuota.triggerConversationCompact,
      };
    }
  } catch (error) { dispose(); throw error; }
}

mountDesktop(typeof ctx === 'undefined' ? {} : ctx || {});
