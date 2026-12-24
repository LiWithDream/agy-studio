import { makeTempDir } from '../helpers/tmp.mjs';
import { withDomGlobals } from '../helpers/dom.mjs';
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
const {
  AUTONOMY_PROFILE_KEYS, AUTONOMY_PROFILE_PRESETS, DEFAULT_STUDIO_PREFS, buildAutonomyProfilePatch, diffAutonomyProfileOverrides, resolveAutonomyProfileState,
  sanitizeStudioPrefs
} = await import('../../studio/shared/prefs-schema.mjs');
const { loadStudioPrefs, saveStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
const { createStudioPrefsRuntime } = await import('../../desktop/modules/studio-prefs.mjs');
const { AUTONOMY_PILL_ID, LEGACY_ROW1_NODE_IDS, cleanupLegacyRow1Pills, createAutonomyPillRuntime, resolveAutonomyPillViewModel } = await import('../../desktop/modules/autonomy-pill.mjs');
const { createFooterUnifiedRuntime } = await import('../../desktop/modules/footer-unified.mjs');
const { OWN_FOOTER_PILL_IDS, OWN_HOST_IDS, OWN_ROW1_PILL_IDS } = await import('../../desktop/core/dom.mjs');
const { createStudioSettingsRuntime } = await import('../../desktop/modules/studio-settings.mjs');
const { renderL1, renderL2Automation, renderL2Chat, renderL2Models, renderL2Rules, renderL3ModelsCatalog } = await import('../../desktop/modules/settings/views.mjs');
const { createMagaKernel } = await import('../../desktop/core/kernel.mjs');
const { createResumeBannerRuntime } = await import('../../desktop/modules/resume-banner.mjs');
const { createOpusGatePillRuntime } = await import('../../desktop/modules/opus-gate-pill.mjs');
const { createAutoCompactRuntime } = await import('../../desktop/modules/auto-compact.mjs');
const { createAnchorsPillRuntime } = await import('../../desktop/modules/anchors-pill.mjs');
const { createVerifyLandSignalRuntime } = await import('../../desktop/modules/verify-land-signal.mjs');
const { isConversationBusy, isHandoffBusy } = await import('../../desktop/core/env.mjs');

function setupDom(t, { window }) {
  const { KeyboardEvent, MutationObserver, requestAnimationFrame, cancelAnimationFrame, getComputedStyle } = window;
  withDomGlobals(t, { window, KeyboardEvent, MutationObserver, requestAnimationFrame, cancelAnimationFrame, getComputedStyle });
  t.after(() => window.close());
}

function checkFields(actual, expected) { for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key); }

test('Autonomy Profile presets: solo/guarded/fleet map cleanly, preserve user opusGateModel, and seed fleet highWaterPct only from 0', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.autonomyProfile, 'guarded');
  assert.equal(DEFAULT_STUDIO_PREFS.fastIoRulesEnabled, true);
  assert.equal(DEFAULT_STUDIO_PREFS.commandGuardMode, 'catastrophic');
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactHighWaterPct, 80);
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactThresholdPct, 80);
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactMinWaitSec, 360);
  assert.equal(DEFAULT_STUDIO_PREFS.autoCompactEosLeakGuard, false);
  assert.deepEqual(DEFAULT_STUDIO_PREFS.autoCompactTriggers, { longTimer: true, modelRequest: false, highWater: true });
  assert.equal(sanitizeStudioPrefs({}).commandGuardMode, 'catastrophic');
  assert.equal(sanitizeStudioPrefs({ commandGuardMode: 'off' }).commandGuardMode, 'off');
  assert.equal(sanitizeStudioPrefs({ commandGuardMode: 'strict' }).commandGuardMode, 'strict');
  assert.equal(sanitizeStudioPrefs({ commandGuardMode: 'bogus' }).commandGuardMode, 'catastrophic');
  assert.equal(sanitizeStudioPrefs({}).fastIoRulesEnabled, true);
  assert.equal(sanitizeStudioPrefs({ fastIoRulesEnabled: false }).fastIoRulesEnabled, false);
  assert.equal(sanitizeStudioPrefs({ fastIoRulesEnabled: 'no' }).fastIoRulesEnabled, true);
  assert.equal('anchorsProposalsEnabled' in DEFAULT_STUDIO_PREFS, false, 'retired anchorsProposalsEnabled removed from schema');
  assert.deepEqual(Object.keys(AUTONOMY_PROFILE_PRESETS).sort(), ['fleet', 'guarded', 'solo']);
  assert.deepEqual([...AUTONOMY_PROFILE_KEYS], ['opusGateMode', 'autoCompactMode', 'autoCompactTriggers', 'fleetVerifyMode']);
  const defSanitized = sanitizeStudioPrefs({}); assert.equal(defSanitized.autonomyProfile, 'guarded');
  assert.deepEqual(resolveAutonomyProfileState(defSanitized), { baseProfile: 'guarded', effectiveProfile: 'guarded', isCustom: false, overriddenKeys: [] });
  const quietSafety = sanitizeStudioPrefs({ resumeBannerEnabled: false, anchorsMode: 'off', fastIoRulesEnabled: false });
  assert.equal(quietSafety.fastIoRulesEnabled, false);
  assert.equal(resolveAutonomyProfileState(quietSafety).isCustom, false);
  for (const profileId of ['solo', 'guarded', 'fleet']) {
    assert.equal('fastIoRulesEnabled' in buildAutonomyProfilePatch(profileId, quietSafety), false, `${profileId} patch preserves fastIoRulesEnabled`);
    assert.equal('commandGuardMode' in buildAutonomyProfilePatch(profileId, quietSafety), false, `${profileId} patch preserves commandGuardMode`);
  }
  const soloPatch = buildAutonomyProfilePatch('solo', quietSafety);
  checkFields(soloPatch, { autonomyProfile: 'solo', opusGateMode: 'off', autoCompactMode: 'semi', fleetVerifyMode: 'off' });
  assert.deepEqual(soloPatch.autoCompactTriggers, { longTimer: true, modelRequest: false, highWater: false });
  assert.equal('anchorsMode' in soloPatch, false, 'switching profile preserves explicit anchorsMode kill-switch');
  assert.equal('resumeBannerEnabled' in soloPatch, false, 'switching profile preserves explicit resume toggle');
  assert.equal('opusGateModel' in soloPatch, false, 'switching profile never clobbers chosen reviewer model');
  assert.equal('autoCompactHighWaterPct' in soloPatch, false);
  const fleetFromZero = buildAutonomyProfilePatch('fleet', { ...defSanitized, autoCompactHighWaterPct: 0, autoCompactHighWaterTokens: 0 });
  checkFields(fleetFromZero, { autonomyProfile: 'fleet', opusGateMode: 'on', autoCompactMode: 'auto', fleetVerifyMode: 'auto' });
  assert.deepEqual(fleetFromZero.autoCompactTriggers, { longTimer: true, modelRequest: false, highWater: true });
  assert.equal(fleetFromZero.autoCompactHighWaterPct, 80); assert.equal(fleetFromZero.autoCompactHighWaterTokens, 300000);
  const fleetFromCustom75 = buildAutonomyProfilePatch('fleet', { ...defSanitized, autoCompactHighWaterPct: 75, autoCompactHighWaterTokens: 250000 });
  assert.equal('autoCompactHighWaterPct' in fleetFromCustom75, false, 'preserves user-chosen non-zero highWaterPct');
  assert.equal('autoCompactHighWaterTokens' in fleetFromCustom75, false, 'preserves user-chosen non-zero highWaterTokens');
});

test('v3 autonomy profiles and explicit overrides round-trip through studio-prefs.json', t => {
  const stateDir = makeTempDir('agy-autonomy-prefs-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  for (const profile of ['solo', 'guarded', 'fleet']) {
    const prefs = buildAutonomyProfilePatch(profile, DEFAULT_STUDIO_PREFS);
    assert.equal(saveStudioPrefs({ replace: true, prefs }, { stateDir }).ok, true);
    const loaded = loadStudioPrefs({ stateDir }); assert.equal(loaded.schemaVersion, 3);
    assert.equal(loaded.autonomyProfile, profile); assert.deepEqual(diffAutonomyProfileOverrides(loaded), []);
  }
  saveStudioPrefs({ opusGateMode: 'off', opusGateModel: 'split' }, { stateDir });
  saveStudioPrefs({ motionLevel: 'reduced' }, { stateDir }); const current = loadStudioPrefs({ stateDir });
  checkFields(current, { autonomyProfile: 'fleet', opusGateModel: 'split', opusGateMode: 'off' });
  assert.deepEqual(resolveAutonomyProfileState(current).overriddenKeys, ['opusGateMode']);
});

test('resolveAutonomyPillViewModel enforces strict priority order, custom dot metadata & busy suppression', () => {
  const basePrefs = sanitizeStudioPrefs({ autonomyProfile: 'guarded' });
  const vmRev = resolveAutonomyPillViewModel({
    cid: 'c1', prefs: basePrefs, isZh: true, resume: { available: true, reasonText: 'aborted' },
    review: { activeReview: { id: 'sub-1', model: 'opus', calls: 2, outTok: 400, linkedOpen: false, tip: 'reviewing' }, proposal: { kind: 'risk', reason: 'x' } },
    compact: { available: true, request: { id: 'ac1', ctxPct: 62 }, ctxPct: 62 }, handoff: { enabled: true, compactionCount: 4, recommended: true }
  });
  checkFields(vmRev, { state: 'reviewing', visible: true, reviewing: true, canDismiss: false, badgeText: '' });
  const vmRes = resolveAutonomyPillViewModel({
    cid: 'c1', prefs: basePrefs, isZh: false, resume: { available: true, reasonText: 'Previous run stopped' },
    review: { proposal: { kind: 'risk', reason: 'diff' }, defaultModel: 'opus' }, compact: { available: true, request: { id: 'ac1', ctxPct: 60 }, ctxPct: 60 },
    handoff: { enabled: true, compactionCount: 3, recommended: true }
  });
  checkFields(vmRes, { state: 'resume', visible: true, tone: 'warn', canDismiss: true, dismissTarget: 'resume', readyActionCount: 2 });
  const vmProp = resolveAutonomyPillViewModel({
    cid: 'c1', prefs: basePrefs, isZh: false, review: { proposal: { kind: 'plan', reason: 'Plan ready', quotaBlocked: false, model: 'carbon' }, defaultModel: 'carbon' },
    compact: { available: true, request: { id: 'ac1', ctxPct: 58 }, ctxPct: 58 }, handoff: { enabled: true, compactionCount: 3, recommended: true }
  });
  checkFields(vmProp, { state: 'compact', dismissTarget: 'compact', readyActionCount: 1 });
  const vmAc = resolveAutonomyPillViewModel({
    cid: 'c1', prefs: basePrefs, isZh: true, isBusy: true, isHandoffBusy: false, compact: { available: true, request: { id: 'ac1', ctxPct: 64 }, ctxPct: 64 },
    handoff: { enabled: true, compactionCount: 3, recommended: true }
  });
  checkFields(vmAc, { state: 'compact', label: '建议压缩 (64%)', tightLabel: '64%', readyActionCount: 1 });
  const vmAcBlocked = resolveAutonomyPillViewModel({
    cid: 'c1', prefs: basePrefs, isZh: true, isBusy: true, isHandoffBusy: true, compact: { available: true, request: { id: 'ac1', ctxPct: 64 }, ctxPct: 64 },
    handoff: { enabled: false, compactionCount: 0 }
  });
  assert.equal(vmAcBlocked.state, 'idle'); assert.equal(vmAcBlocked.visible, false);
  const vmHo = resolveAutonomyPillViewModel({ cid: 'c1', prefs: basePrefs, isZh: false, handoff: { enabled: true, compactionCount: 3, handedOff: true, handoffTarget: { cid: 'c2', title: 'Next' } } });
  checkFields(vmHo, { state: 'idle', visible: false });
  const vmH = resolveAutonomyPillViewModel({ cid: 'c1', prefs: basePrefs, isZh: false, handoff: { enabled: true, compactionCount: 3, recommended: true } });
  checkFields(vmH, {
    state: 'handoff', visible: true, tone: 'neutral', iconKind: 'handoff', label: 'Continue in new chat',
    tightLabel: 'G3', readyActionCount: 0, canDismiss: true, dismissTarget: 'handoff', dismissPayload: 3,
  });
  const handoff = { enabled: true, compactionCount: 3, recommended: true };
  for (const override of [
    { isHandoffBusy: true }, { prefs: { anchorsMode: 'off' } },
    { handoff: { ...handoff, inFlight: true } }, { handoff: { ...handoff, dismissed: true } },
  ]) {
    assert.equal(resolveAutonomyPillViewModel({ cid: 'c1', handoff, ...override }).state, 'idle');
  }
  const vmIdle0 = resolveAutonomyPillViewModel({ cid: 'c1', prefs: sanitizeStudioPrefs(buildAutonomyProfilePatch('fleet')), isZh: false });
  checkFields(vmIdle0, { state: 'idle', visible: false, profile: 'fleet', badgeText: '' });
  const vmIdleCustom = resolveAutonomyPillViewModel({ cid: 'c1', prefs: sanitizeStudioPrefs({ ...basePrefs, opusGateMode: 'off' }), isZh: true });
  checkFields(vmIdleCustom, { state: 'idle', visible: false, isCustom: true, badgeText: '' });
  const vmBusySuppressed = resolveAutonomyPillViewModel({
    cid: 'c1', prefs: basePrefs, isZh: true, isBusy: true, resume: { available: true, reasonText: 'aborted' },
    review: { proposal: { kind: 'risk', reason: 'x' }, defaultModel: 'opus' }, compact: { available: true, request: { id: 'ac1', ctxPct: 72 }, ctxPct: 72 },
    handoff: { enabled: true, compactionCount: 3, recommended: true }
  });
  assert.equal(vmBusySuppressed.state, 'idle'); assert.equal(vmBusySuppressed.visible, false);
  const vmBusyActiveReview = resolveAutonomyPillViewModel({
    cid: 'c1', prefs: basePrefs, isZh: true, isBusy: true,
    review: { activeReview: { id: 'sub-1', model: 'carbon', calls: 1, outTok: 200, linkedOpen: false, tip: 'reviewing' }, proposal: { kind: 'risk', reason: 'x' } }
  });
  assert.equal(vmBusyActiveReview.state, 'reviewing'); assert.equal(vmBusyActiveReview.visible, true);
});

test('Unified #agy-autonomy-pill DOM invariants, direct-click actions, dismiss forwarding & Row-1 overflow tier downgrade', async t => {
  assert.deepEqual(Array.from(OWN_ROW1_PILL_IDS), [AUTONOMY_PILL_ID]);
  assert.equal(OWN_FOOTER_PILL_IDS.has(AUTONOMY_PILL_ID), true); assert.equal(OWN_HOST_IDS.has(AUTONOMY_PILL_ID), true);
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body> <div id="antigravity.agentSidePanelInputBox"> <div data-lexical-editor="true"></div> <div class="agy-composer-footer">
    <div class="left-group"> <div id="agy-resume-pill">stale-res</div> <div id="agy-opus-gate-pill">stale-og</div> <div id="agy-auto-compact-pill">stale-ac</div>
    <div id="agy-anchors-pill">stale-anc</div> <div id="agy-autonomy-menu">stale-menu</div> <button id="native-add-ctx" type="button">+</button> </div>
    <div class="right-group"><button type="button">Turbo</button><button type="button">Send</button></div> </div> </div> </body></html>`, { url: 'http://127.0.0.1/c/conv-auto-ui-1' });
  setupDom(t, dom); const actionLog = [];
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded', opusGateModel: 'opus' } });
  const mockResume = {
    available: true,
    getSignal: cid => (mockResume.available && cid === 'conv-auto-ui-1' ? { available: true, cid, lastIdx: 7, reason: 'error', reasonText: '执行遇到错误', tip: '继续' } : { available: false }),
    triggerResume: (cid, idx) => { actionLog.push(['resume', cid, idx]); mockResume.available = false; return true; },
    dismissResume: cid => { actionLog.push(['dismiss-resume', cid]); mockResume.available = false; }
  };
  let reviewActive = true;
  const mockReview = {
    getSignal: () => ({
      enabled: true, mode: studioPrefs.get().opusGateMode, defaultModel: studioPrefs.get().opusGateModel, activeReview: null,
      proposal: reviewActive ? { kind: 'risk', diffHash: 'sha-exact-42', kindLabel: '高风险变更', formattedReason: '涉及核心文件', quotaBlocked: false, model: studioPrefs.get().opusGateModel } : null,
      computePoolState: () => ({ spec: { shortLabel: 'Opus High', poolLabel: 'Claude' }, fiveHourPct: 65, weeklyPct: 80, quotaBlocked: false })
    }),
    runReview: (kind, model) => actionLog.push(['review', kind, model]),
    dismissProposal: (cid, prop) => { actionLog.push(['dismiss-review', cid, prop?.diffHash || '']); reviewActive = false; }
  };
  let compactActive = true;
  const mockCompact = {
    getSignal: () => compactActive ? { available: true, request: { id: 'ac-9', ctxPct: 61 }, ctxPct: 61, label: '建议压缩 (61%)', tip: '趁热执行 /compact', inFlight: false } : { available: false },
    triggerCompact: (cid, req) => actionLog.push(['compact', cid, req.id]),
    dismissCompact: (cid, req) => { actionLog.push(['dismiss-compact', cid, req?.id || '']); compactActive = false; }
  };
  const rt = createAutonomyPillRuntime({ studioPrefs, resumeController: mockResume, reviewController: mockReview, compactController: mockCompact });
  const footerRt = createFooterUnifiedRuntime();
  try {
    rt.mount(); rt.sync();
    for (const legacyId of LEGACY_ROW1_NODE_IDS) { assert.equal(document.getElementById(legacyId), null, `legacy node #${legacyId} removed`); }
    const leftGroup = document.querySelector('.left-group'); const nativeAdd = document.getElementById('native-add-ctx');
    const pill = document.getElementById(AUTONOMY_PILL_ID); assert.ok(pill && !pill.hidden);
    assert.equal(pill.tagName, 'DIV'); assert.equal(pill.getAttribute('data-maga-own'), '1');
    assert.equal(leftGroup.querySelector(':scope > button:first-of-type'), nativeAdd);
    assert.equal(pill.getAttribute('data-state'), 'resume'); pill.querySelector('.agy-auto-main').click();
    assert.deepEqual(actionLog[0], ['resume', 'conv-auto-ui-1', 7]);
    assert.equal(document.getElementById('agy-autonomy-menu'), null); rt.sync();
    assert.equal(pill.getAttribute('data-state'), 'compact');
    const footer = document.querySelector('.agy-composer-footer');
    const rightGroup = footer.querySelector('.right-group');
    footer.getBoundingClientRect = () => ({ width: 380, height: 60, top: 0, left: 0, right: 380, bottom: 60 });
    nativeAdd.getBoundingClientRect = () => ({ width: 28, height: 28, top: 0, left: 0, right: 28, bottom: 28 });
    rightGroup.getBoundingClientRect = () => ({ width: 220, height: 28, top: 0, left: 160, right: 380, bottom: 28 });
    pill.getBoundingClientRect = () => {
      const t = footer.getAttribute('data-agy-dock-tier'); const w = t === 'icon' ? 32 : t === 'tight' ? 80 : 155;
      return { width: w, height: 28, top: 0, left: 34, right: 34 + w, bottom: 28 };
    };
    footerRt.sync();
    assert.equal(footer.getAttribute('data-agy-dock-tier'), 'tight', 'footer-unified steps down tier to prevent Row-1 overlap');
    pill.querySelector('.agy-auto-main').click(); assert.deepEqual(actionLog[1], ['compact', 'conv-auto-ui-1', 'ac-9']);
    pill.querySelector('.agy-auto-dismiss').click(); assert.deepEqual(actionLog[2], ['dismiss-compact', 'conv-auto-ui-1', 'ac-9']);
    assert.equal(pill.hidden, true, 'idle state hides pill completely');
    assert.equal(pill.getAttribute('data-state'), 'idle');
  } finally { footerRt.dispose(); rt.dispose(); studioPrefs.dispose(); }
});

test('Studio Settings flattened 7-category L1, zero profile cards, and clean automation/rules/models/chat views', async t => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="en"><body> <div id="ag-claude-ux-settings-panel"></div> </body></html>`, { url: 'http://127.0.0.1/c/conv-settings-test' });
  setupDom(t, dom);
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded', opusGateModel: 'opus' } });
  const settingsRt = createStudioSettingsRuntime({ studioPrefs });
  const tick = () => new Promise(r => setTimeout(r, 0));
  const fleetSyncCalls = []; const fastIoSyncCalls = [];
  const prevProjectCall = window.__agProjectCall;
  window.__agProjectCall = async (action, payload) => {
    if (action === 'fleet.plugin.sync') fleetSyncCalls.push(payload);
    if (action === 'studio.fastIo.sync') { fastIoSyncCalls.push(payload); return { ok: true, installed: payload?.enabled !== false && payload?.remove !== true }; }
    return { ok: true };
  };
  try {
    settingsRt.sync(); const root = document.getElementById('agy-maga-settings-root'); assert.ok(root);
    assert.equal(root.classList.contains('is-page'), true);
    const railCats = Array.from(root.querySelectorAll('[data-ms-rail-cat]')).map(el => el.getAttribute('data-ms-rail-cat'));
    assert.deepEqual(railCats, ['chat', 'models', 'automation', 'rules', 'appearance', 'remote', 'system']);
    assert.equal(root.querySelectorAll('[data-ms-profile]').length, 0, 'legacy autonomy profile cards removed');
    assert.equal(root.querySelector('[data-ms-action="toggle-autonomy-advanced"]'), null);
    assert.equal(root.querySelector('[data-ms-action="reset-autonomy-profile"]'), null);

    // Chat L2 default in page mode
    assert.ok(root.querySelector('[data-ms-key="hideThinkingProse"]'));
    assert.ok(root.querySelector('[data-ms-seg-kind="step"]'));

    // Automation L2: fleet delegation, collapsible review guardrails, 2-trigger auto-compact
    root.querySelector('[data-ms-rail-cat="automation"]').click(); await tick();
    const fleetSw = root.querySelector('[data-ms-kind="studio"][data-ms-key="fleetDelegationEnabled"]');
    assert.ok(fleetSw, 'fleetDelegationEnabled switch renders in automation');
    assert.equal(fleetSw.getAttribute('aria-checked'), 'true');
    fleetSw.click(); await tick();
    assert.equal(studioPrefs.get().fleetDelegationEnabled, false);
    assert.deepEqual(fleetSyncCalls.at(-1), { remove: true });
    root.querySelector('[data-ms-kind="studio"][data-ms-key="fleetDelegationEnabled"]').click(); await tick();
    assert.equal(studioPrefs.get().fleetDelegationEnabled, true);
    assert.deepEqual(fleetSyncCalls.at(-1), { remove: false });

    const guardrailsBtn = root.querySelector('[data-ms-action="toggle-review-guardrails"]');
    assert.equal(guardrailsBtn?.getAttribute('aria-expanded'), 'false');
    assert.equal(root.querySelector('[data-ms-guardrails-body="1"]'), null);
    guardrailsBtn.click(); await tick();
    assert.equal(root.querySelector('[data-ms-action="toggle-review-guardrails"]')?.getAttribute('aria-expanded'), 'true');
    assert.ok(root.querySelector('[data-ms-guardrails-body="1"]'));
    assert.equal(root.querySelectorAll('[data-ms-kind="opus-cp"]').length, 3);

    assert.equal(root.querySelector('[data-ms-seg-key="autoCompactMinWaitSec"]'), null);
    assert.equal(root.querySelector('[data-ms-kind="ac-trigger"][data-ms-key="modelRequest"]'), null);
    assert.ok(root.querySelector('[data-ms-seg-key="autoCompactHighWaterPct"][data-ms-seg-val="80"]'));
    assert.ok(root.querySelector('[data-ms-kind="ac-trigger"][data-ms-key="longTimer"]'));
    assert.ok(root.querySelector('[data-ms-kind="ac-trigger"][data-ms-key="highWater"]'));

    // Rules L2: fastIoRulesEnabled, commandGuardMode, independent of applyAutonomyProfile
    root.querySelector('[data-ms-rail-cat="rules"]').click(); await tick();
    const fastIoSw = root.querySelector('[data-ms-kind="studio"][data-ms-key="fastIoRulesEnabled"]');
    assert.ok(fastIoSw, 'fastIoRulesEnabled switch renders in rules');
    assert.equal(fastIoSw.getAttribute('aria-checked'), 'true');
    fastIoSw.click(); await tick();
    assert.equal(studioPrefs.get().fastIoRulesEnabled, false);
    assert.deepEqual(fastIoSyncCalls.at(-1), { remove: true, enabled: false });
    assert.ok(root.querySelector('[data-ms-seg-key="commandGuardMode"][data-ms-seg-val="catastrophic"]'));
    root.querySelector('[data-ms-seg-key="commandGuardMode"][data-ms-seg-val="off"]').click(); await tick();
    assert.equal(studioPrefs.get().commandGuardMode, 'off');
    root.querySelector('[data-ms-seg-key="commandGuardMode"][data-ms-seg-val="catastrophic"]').click(); await tick();
    assert.equal(studioPrefs.get().commandGuardMode, 'catastrophic');

    const importedStandalone = await studioPrefs.importConfig({ fastIoRulesEnabled: false });
    assert.equal(importedStandalone.ok, true, 'importConfig must recognize standalone { fastIoRulesEnabled: false }');
    assert.equal(studioPrefs.get().fastIoRulesEnabled, false);
    studioPrefs.applyAutonomyProfile('fleet');
    assert.equal(studioPrefs.get().fastIoRulesEnabled, false, 'switching autonomyProfile must not clobber fastIoRulesEnabled');
    studioPrefs.applyAutonomyProfile('solo');
    assert.equal(studioPrefs.get().fastIoRulesEnabled, false, 'switching back to solo must not clobber fastIoRulesEnabled');
    studioPrefs.patch({ fastIoRulesEnabled: true }, { skipDaemon: true });

    // Standalone L1 + L2 view renders
    const zhHost = document.createElement('div');
    zhHost.appendChild(renderL1(studioPrefs.get(), { modules: {} }, { families: [], executors: [] }, { studioPrefs, state: {}, L: zh => zh }));
    assert.equal(zhHost.querySelectorAll('[data-ms-profile]').length, 0);
    assert.equal(zhHost.querySelector('[data-ms-action="toggle-autonomy-advanced"]'), null);
    assert.equal(zhHost.querySelector('[data-ms-action="reset-autonomy-profile"]'), null);
    assert.deepEqual(Array.from(zhHost.querySelectorAll('.agy-ms-cat[data-ms-nav]')).map(el => el.getAttribute('data-ms-nav')), ['chat', 'models', 'automation', 'rules', 'appearance', 'remote', 'system']);
    assert.match(zhHost.textContent, /对话与界面/); assert.match(zhHost.textContent, /模型与工具/);
    assert.match(zhHost.textContent, /协作与自动化/); assert.match(zhHost.textContent, /安全与行为/);

    const l2ModelsHost = document.createElement('div');
    l2ModelsHost.appendChild(renderL2Models(studioPrefs.get(), { families: [], executors: [] }, {
      studioPrefs, state: {}, L: (_zh, en) => en,
      renderCapsulePreview: (_p, d) => Object.assign((d || document).createElement('div'), { className: 'agy-ms-preview-stage' })
    }));
    for (const nav of ['models-catalog', 'models-codex']) { assert.ok(l2ModelsHost.querySelector(`[data-ms-nav="${nav}"]`)); }
    assert.ok(l2ModelsHost.querySelector('[data-ms-action="open-mcp-servers"]'));
    assert.ok(l2ModelsHost.querySelector('.agy-ms-preview-stage'));
    for (const retired of ['models-opus-gate', 'models-tiers', 'models-hidden', 'models-theme']) { assert.equal(l2ModelsHost.querySelector(`[data-ms-nav="${retired}"]`), null); }
    assert.equal(l2ModelsHost.querySelector('[data-ms-seg-key="opusGateModel"][data-ms-seg-val="carbon"]'), null);

    const l3CatalogHost = document.createElement('div');
    l3CatalogHost.appendChild(renderL3ModelsCatalog(studioPrefs.get(), { families: [], executors: [] }, { L: (_zh, en) => en }));
    assert.ok(l3CatalogHost.querySelector('[data-ms-key="customizeModelList"]'));
    assert.ok(l3CatalogHost.querySelector('[data-ms-action="show-all-models"]'));

    const l2ChatHost = renderL2Chat(studioPrefs.get(), { modules: { claudeUxCodeFold: true } }, { studioPrefs, L: (_zh, en) => en });
    assert.ok(l2ChatHost.querySelector('[data-ms-key="hideThinkingProse"]'));
    assert.equal(l2ChatHost.querySelector('[data-ms-nav="stream-auto-compact"]'), null);
    assert.equal(l2ChatHost.querySelector('[data-ms-key="anchorsProposalsEnabled"], [data-ms-seg-key="anchorsMode"], [data-ms-key="resumeBannerEnabled"]'), null);

    const l2AutoHost = renderL2Automation(studioPrefs.get(), { state: {}, L: (_zh, en) => en });
    assert.ok(l2AutoHost.querySelector('[data-ms-action="toggle-review-guardrails"]'));
    const l2RulesHost = renderL2Rules(studioPrefs.get(), { state: {}, L: (_zh, en) => en });
    assert.ok(l2RulesHost.querySelector('[data-ms-nav="rules-git-repos"]'));
  } finally { window.__agProjectCall = prevProjectCall; settingsRt.dispose(); studioPrefs.dispose(); }
});

test('cleanupLegacyRow1Pills safely returns 0 on null/empty document', () => { assert.equal(cleanupLegacyRow1Pills(null), 0); });

test('Anti-flicker regressions: zero MagaKernel idle flush loop, zero idle DOM footprint, openMenu settings delegation', async t => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body> <div id="antigravity.agentSidePanelInputBox"> <div data-lexical-editor="true"></div> <div class="agy-composer-footer">
    <div class="left-group"><button id="native-add-ctx" type="button">+</button></div> <div class="right-group"><button type="button">Send</button></div> </div> </div>
    </body></html>`, { url: 'http://127.0.0.1/' });
  setupDom(t, dom); Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  const rpcCalls = [];
  window.__agProjectCall = async (action, payload) => {
    rpcCalls.push({ action, payload });
    if (action === 'opus.status.get') {
      return {
        ok: true, quotaState: { claude: { fiveHourRemainingPct: 84, weeklyRemainingPct: 62 }, gemini: { fiveHourRemainingPct: 91, weeklyRemainingPct: 77 } }, proposal: null
      };
    }
    if (action === 'compact.status.get') return { ok: true, request: null };
    if (action === 'anchors.status.get') return { ok: true, compactionCount: 0 };
    if (action === 'conversation.resumeState.get') return { ok: true, interrupted: false };
    return { ok: true };
  };
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded', opusGateMode: 'off', opusGateModel: 'opus' } });
  const kernel = createMagaKernel({ minStreamSyncGapMs: 10, fallbackPollMs: 60000 }); let autonomyPill = null;
  const onSignalChange = () => { if (autonomyPill?.sync?.()) kernel.markDirty('composer', false); };
  const resume = createResumeBannerRuntime({ studioPrefs, onStateChange: onSignalChange });
  const review = createOpusGatePillRuntime({ studioPrefs, onStateChange: onSignalChange });
  const compact = createAutoCompactRuntime({ studioPrefs, onStateChange: onSignalChange });
  const handoff = createAnchorsPillRuntime({ studioPrefs, onStateChange: onSignalChange });
  autonomyPill = createAutonomyPillRuntime({
    studioPrefs, resumeController: resume, reviewController: review, compactController: compact, handoffController: handoff,
    onPillVisualChange: () => kernel.markDirty('composer', false)
  });
  kernel.register({ id: 'resume-banner', ...resume }); kernel.register({ id: 'opus-gate-pill', ...review });
  kernel.register({ id: 'auto-compact', ...compact }); kernel.register({ id: 'anchors-pill', ...handoff });
  kernel.register({ id: 'autonomy-pill', ...autonomyPill });
  try {
    kernel.start(); await new Promise(r => setTimeout(r, 40)); const flushesAfterBoot = kernel.getStats().flushCount;
    await new Promise(r => setTimeout(r, 120));
    assert.equal(kernel.getStats().flushCount, flushesAfterBoot, 'idle autonomy controllers must never re-trigger infinite MagaKernel composer flushes');
    const pill = document.getElementById(AUTONOMY_PILL_ID);
    assert.ok(!pill || pill.hidden === true, 'idle state leaves zero visible pill');
    assert.equal(document.getElementById('agy-autonomy-menu'), null);
    const settingsRt = createStudioSettingsRuntime({ studioPrefs });
    window.__agyStudio = Object.freeze({ settings: settingsRt });
    try {
      autonomyPill.openMenu(); const drawer = document.getElementById('agy-maga-settings-drawer');
      assert.equal(drawer?.getAttribute('data-open'), '1', 'openMenu delegates to Studio Settings drawer');
      assert.equal(drawer.querySelector('[data-ms-profile]'), null);
      assert.equal(drawer.querySelector('[data-ms-action="reset-autonomy-profile"]'), null);
      assert.equal(drawer.querySelectorAll('.agy-ms-cat[data-ms-nav]').length, 7);
      drawer.querySelector('[data-ms-nav="automation"]').click();
      drawer.querySelector('[data-ms-seg-key="opusGateMode"][data-ms-seg-val="on"]').click();
      await new Promise(r => setTimeout(r, 20)); assert.equal(studioPrefs.get().opusGateMode, 'on');
      assert.ok(rpcCalls.some(c => c.action === 'opus.plugin.sync'), 'enabling opusGateMode via Studio Settings must sync managed plugin');
    } finally { delete window.__agyStudio; settingsRt.dispose(); }
  } finally { kernel.dispose(); studioPrefs.dispose(); }
});

test('Autonomy pill & Settings L1 render distinct Pure-DOM SVG icons', async t => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN" data-ag-theme-mode="dark"><body> <div id="antigravity.agentSidePanelInputBox"> <div class="agy-composer-footer">
    <div class="left-group"><button id="native-add-ctx" type="button">+</button></div> <div class="right-group"><button type="button">Send</button></div> </div> </div>
    </body></html>`, { url: 'http://127.0.0.1/c/conv-profile-icons' });
  setupDom(t, dom);
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded', opusGateModel: 'opus' } });
  let resumeOn = false; let compactOn = false;
  const rt = createAutonomyPillRuntime({
    studioPrefs, resumeController: { getSignal: () => ({ available: resumeOn, cid: 'conv-profile-icons' }) },
    compactController: { getSignal: () => compactOn ? { available: true, request: { id: 'ac-ico', ctxPct: 60 }, ctxPct: 60 } : { available: false } }
  });
  try {
    rt.sync(); assert.equal(document.getElementById(AUTONOMY_PILL_ID), null); resumeOn = true; rt.sync();
    const pill = document.getElementById(AUTONOMY_PILL_ID); assert.ok(pill && !pill.hidden);
    assert.equal(pill.querySelector('.agy-auto-ico svg')?.getAttribute('data-agy-icon'), 'resume'); resumeOn = false;
    compactOn = true; rt.sync();
    assert.equal(pill.querySelector('.agy-auto-ico svg')?.getAttribute('data-agy-icon'), 'compact');
    const l1Host = document.createElement('div');
    l1Host.appendChild(renderL1(studioPrefs.get(), { modules: {} }, { families: [], executors: [] }, { studioPrefs, state: {}, L: zh => zh }));
    assert.equal(l1Host.querySelectorAll('[data-ms-profile]').length, 0);
    assert.equal(l1Host.querySelector('[data-ms-action="toggle-autonomy-advanced"]'), null);
    assert.equal(l1Host.querySelector('[data-ms-action="reset-autonomy-profile"]'), null);
    for (const cat of ['chat', 'models', 'automation', 'rules', 'appearance', 'remote', 'system']) {
      assert.ok(l1Host.querySelector(`[data-ms-nav="${cat}"] .agy-ms-cat-ico svg`), `L1 ${cat} row renders SVG icon`);
    }
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('createVerifyLandSignalRuntime settles on busy->idle, enforces fleetVerifyMode, broadcasts & opens/dismisses cleanly', async t => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body> <div id="antigravity.agentSidePanelInputBox">
    <div class="agy-composer-footer"><div class="left-group"></div><div class="right-group"></div></div> </div> </body></html>`, { url: 'http://127.0.0.1/c/conv-vl-1' });
  setupDom(t, dom);
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: buildAutonomyProfilePatch('guarded') });
  let statusPayload = {
    ok: true, isLinkedWorktree: true, repoRoot: '/tmp/repo', worktreePath: '/tmp/repo-wt/feat-vl', branch: 'feat/vl', baseBranch: 'main', headSha: '1111111',
    headShortSha: '1111111', dirtyCount: 0, ahead: 2, behind: 0, filesChanged: 2, added: 12, deleted: 3, verificationState: 'passed', antiCheatAvailable: true,
    antiCheatPassed: true, canLand: true, collisions: []
  };
  const broadcastEvents = []; const openEvents = [];
  window.addEventListener('agy:verify-land-status', ev => broadcastEvents.push(ev.detail));
  window.addEventListener('agy:open-verify-land-menu', ev => openEvents.push(ev.detail)); let stateChanges = 0;
  const vl = createVerifyLandSignalRuntime({
    studioPrefs, onStateChange: () => { stateChanges += 1; },
    callProject: async action => {
      if (action === 'git.worktreeBindings.get') {
        return { ok: true, entries: { 'conv-vl-1': { cid: 'conv-vl-1', worktreePath: '/tmp/repo-wt/feat-vl', repoRoot: '/tmp/repo', branch: 'feat/vl' } } };
      }
      if (action === 'git.landingStatus.get') { return statusPayload; }
      return { ok: false };
    }
  });
  try {
    vl.write(null, { cid: 'conv-vl-1', running: true, busy: true }); assert.equal(vl.getSignal('conv-vl-1').active, false);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    vl.write(null, { cid: 'conv-vl-1', running: false, busy: false });
    t.mock.timers.tick(900);
    t.mock.timers.reset();
    await new Promise(r => setImmediate(r));
    const sigReady = vl.getSignal('conv-vl-1'); assert.equal(sigReady.active, true);
    assert.equal(sigReady.statusKind, 'ready'); assert.ok(stateChanges >= 1);
    assert.ok(broadcastEvents.some(d => d.source === 'signal' && d.cid === 'conv-vl-1'));
    statusPayload = { ...statusPayload, headShortSha: '2222222', canLand: false, verificationState: 'failed' };
    await vl.refreshForCid('conv-vl-1', { force: true });
    assert.equal(vl.getSignal('conv-vl-1').active, false, 'guarded semi stays quiet on non-colliding failed branch');
    studioPrefs.applyAutonomyProfile('fleet'); const sigFleet = vl.getSignal('conv-vl-1');
    assert.equal(sigFleet.active, true, 'fleet auto flags unverified committed branch');
    assert.equal(sigFleet.statusKind, 'blocked'); studioPrefs.applyAutonomyProfile('solo');
    assert.equal(vl.getSignal('conv-vl-1').active, false); studioPrefs.applyAutonomyProfile('fleet');
    assert.equal(vl.openLandMenu('conv-vl-1'), true); assert.equal(openEvents.length, 1);
    assert.equal(openEvents[0].branch || openEvents[0].worktreePath, '/tmp/repo-wt/feat-vl'); vl.dismiss('conv-vl-1');
    assert.equal(vl.getSignal('conv-vl-1').active, false);
    statusPayload = { ...statusPayload, headShortSha: '3333333', canLand: true, verificationState: 'passed' };
    await vl.refreshForCid('conv-vl-1', { force: true });
    assert.equal(vl.getSignal('conv-vl-1').active, true, 'new head SHA clears prior dismiss');
    statusPayload = { ...statusPayload, headShortSha: '4444444', canLand: true, collisions: [], collisionScanStatus: 'failed', collisionScanFailed: true };
    await vl.refreshForCid('conv-vl-1', { force: true }); assert.equal(vl.getSignal('conv-vl-1').statusKind, 'scan_failed');
    assert.equal(vl.getSignal('conv-vl-1').collisionScanFailed, true);
  } finally { vl.dispose(); studioPrefs.dispose(); }
});

test('createVerifyLandSignalRuntime discards stale in-flight refresh after invalidation and re-runs queued force refresh', async t => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body> <div id="antigravity.agentSidePanelInputBox">
    <div class="agy-composer-footer"><div class="left-group"></div><div class="right-group"></div></div> </div> </body></html>`, { url: 'http://127.0.0.1/c/conv-vl-race' });
  setupDom(t, dom);
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: buildAutonomyProfilePatch('fleet') });
  let releaseFirstStatus = null; let firstStatusDone = false; let statusCalls = 0; let worktreeLinked = true;
  const emittedSignals = [];
  window.addEventListener('agy:verify-land-status', ev => { if (ev.detail?.source === 'signal') emittedSignals.push(ev.detail.status); });
  const vl = createVerifyLandSignalRuntime({
    studioPrefs,
    callProject: async action => {
      if (action === 'git.worktreeBindings.get') {
        return {
          ok: true, entries: worktreeLinked ? { 'conv-vl-race': { cid: 'conv-vl-race', worktreePath: '/tmp/repo-wt/feat-race', repoRoot: '/tmp/repo', branch: 'feat/race' } } : {}
        };
      }
      if (action === 'git.landingStatus.get') {
        statusCalls += 1;
        if (statusCalls === 1) {
          await new Promise(resolve => { releaseFirstStatus = resolve; }); firstStatusDone = true;
          return {
            ok: true, isLinkedWorktree: true, repoRoot: '/tmp/repo', worktreePath: '/tmp/repo-wt/feat-race', branch: 'feat/race', baseBranch: 'main', headShortSha: 'aaaa111',
            dirtyCount: 0, ahead: 1, canLand: true, verificationState: 'passed', collisions: []
          };
        }
        return {
          ok: true, isLinkedWorktree: true, repoRoot: '/tmp/repo', worktreePath: '/tmp/repo-wt/feat-race', branch: 'feat/race', baseBranch: 'main', headShortSha: 'bbbb222',
          dirtyCount: 0, ahead: 2, canLand: true, verificationState: 'passed', collisions: []
        };
      }
      return { ok: false };
    }
  });
  try {
    const pendingFirst = vl.refreshForCid('conv-vl-race', { force: true });
    while (!releaseFirstStatus) { await new Promise(r => setTimeout(r, 5)); }
    worktreeLinked = false;
    window.dispatchEvent(new window.CustomEvent('agy:verify-land-status', { detail: { cid: 'conv-vl-race', worktreePath: '/tmp/repo-wt/feat-race', status: null, source: 'topbar' } }));
    releaseFirstStatus(); const firstResult = await pendingFirst; assert.equal(firstStatusDone, true);
    assert.equal(firstResult, null, 'stale in-flight result after null invalidation must be discarded');
    assert.equal(vl.getSignal('conv-vl-race').active, false, 'post-land signal must remain inactive');
    assert.equal(emittedSignals.length, 0, 'stale signal event must not be emitted'); statusCalls = 0;
    releaseFirstStatus = null; worktreeLinked = true;
    const inFlightCall = vl.refreshForCid('conv-vl-race', { force: true });
    while (!releaseFirstStatus) { await new Promise(r => setTimeout(r, 5)); }
    const queuedResult = await vl.refreshForCid('conv-vl-race', { force: true }); assert.equal(queuedResult, null);
    releaseFirstStatus(); await inFlightCall; await new Promise(r => setTimeout(r, 20));
    assert.equal(statusCalls, 2, 'queued force refresh must re-run in finally');
    assert.equal(emittedSignals.length, 2, 'uninvalidated first and queued follow-up refreshes emit signals');
    assert.equal(emittedSignals.at(-1)?.headShortSha, 'bbbb222', 'latest emitted signal reflects queued follow-up');
    assert.equal(vl.getSignal('conv-vl-race').active, true);
  } finally { vl.dispose(); studioPrefs.dispose(); }
});

test('verify-land signal stays headless in topbar/wt-menu and is NOT duplicated in #agy-autonomy-pill', async t => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body> <div id="antigravity.agentSidePanelInputBox"> <div class="agy-composer-footer">
    <div class="left-group"><button id="native-add-ctx" type="button">+</button></div> <div class="right-group"><button type="button">Send</button></div> </div> </div>
    </body></html>`, { url: 'http://127.0.0.1/c/conv-vl-menu' });
  setupDom(t, dom);
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: buildAutonomyProfilePatch('fleet') });
  const rt = createAutonomyPillRuntime({ studioPrefs });
  try {
    rt.sync(); const pill = document.getElementById(AUTONOMY_PILL_ID);
    assert.ok(!pill || pill.hidden === true, 'verify-land is surfaced in conv-topbar/#agy-wt-menu, never duplicated in dock pill');
    assert.equal(document.getElementById('agy-autonomy-menu'), null);
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Standing crons & one-shot timer waits stay quiet for alerts while keeping compact pill available and hiding during active generation', async t => {
  const cid = 'conv-timer-handoff-1';
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body> <div id="root"><div id="sb-host"></div></div> <div data-testid="conversation-view">
    <div data-testid="idle-status-text">Waiting for timer</div> </div> <div id="antigravity.agentSidePanelInputBox"> <div class="agy-composer-footer">
    <div class="left-group"><button id="native-add-ctx" type="button">+</button></div> <div class="right-group">
    <button type="button" data-testid="input-cancel-button">Stop</button> <button type="button">Send</button> </div> </div> </div> </body></html>`, { url: `http://127.0.0.1/c/${cid}` });
  setupDom(t, dom); const idleNode = document.querySelector('[data-testid="idle-status-text"]');
  const cancelBtn = document.querySelector('button[data-testid="input-cancel-button"]'); let idleVisible = false;
  let cancelVisible = false;
  Object.defineProperty(idleNode, 'offsetParent', { get: () => (idleVisible ? document.body : null), configurable: true });
  Object.defineProperty(cancelBtn, 'offsetParent', { get: () => (cancelVisible ? document.body : null), configurable: true });
  const summaryMap = { [cid]: { status: 1, notFullyIdle: false, killed: false, hasRunningSubagents: false, hasActiveChildren: false, backgroundTaskCount: 1, waitingSteps: [], stepCount: 42 } };
  const mockStore = { getState: () => ({ trajectorySummaries: { summaries: summaryMap } }) };
  document.getElementById('sb-host').__reactFiber$mock = { memoizedProps: { store: mockStore }, return: null };
  assert.equal(isConversationBusy(cid), false); assert.equal(isHandoffBusy(cid), false);
  summaryMap[cid].notFullyIdle = true; idleVisible = true; assert.equal(isConversationBusy(cid), true);
  assert.equal(isHandoffBusy(cid), false);
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: buildAutonomyProfilePatch('fleet') }); let compactCalls = 0;
  const mockCompact = { getSignal: () => ({ available: true, request: { id: 'ac-timer-1', ctxPct: 68 }, ctxPct: 68 }), triggerCompact: () => { compactCalls += 1; return true; } };
  const mockResume = { getSignal: () => ({ available: true, cid, lastIdx: 3, reason: 'canceled', reasonText: 'stop' }) };
  const rt = createAutonomyPillRuntime({ studioPrefs, resumeController: mockResume, compactController: mockCompact });
  try {
    rt.sync(); const pill = document.getElementById(AUTONOMY_PILL_ID); assert.ok(pill && !pill.hidden);
    assert.equal(pill.getAttribute('data-state'), 'compact', 'compact pill remains visible during timer wait while resume alert stays quiet');
    pill.querySelector('.agy-auto-main').click();
    assert.equal(compactCalls, 1, 'direct click triggers compact during timer wait'); summaryMap[cid].status = 2;
    cancelVisible = true; assert.equal(isHandoffBusy(cid), true); rt.sync();
    assert.equal(pill.hidden, true, 'compact pill hides while actively generating');
    assert.equal(pill.getAttribute('data-state'), 'idle');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});
