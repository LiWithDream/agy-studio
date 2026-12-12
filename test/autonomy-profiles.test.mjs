/**
 * Hermetic regression suite for AGY Studio v2.0 Pillar 1B:
 * - 3-tier Autonomy Profiles (`solo` / `guarded` / `fleet`) & lossless legacy studio-prefs.json migration
 * - 4-in-1 Unified Row-1 Capsule (`#agy-autonomy-pill` + `#agy-autonomy-menu`), priority order,
 *   Row-1 non-button container invariant, responsive dock tiers & Wave 2 `inboxCount` extension slot
 * - Settings subtraction refactor (L1 top 3-card selector + collapsed Advanced Overrides drawer)
 * - Pillar 2 heuristic anchor-proposal retirement with Pillar 1 (`G` + Handoff) & Pillar 3 (`locks.json` + loop) intact
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {}
const skipDom = !JSDOM;

const {
  AUTONOMY_PROFILE_KEYS,
  AUTONOMY_PROFILE_PRESETS,
  DEFAULT_STUDIO_PREFS,
  buildAutonomyProfilePatch,
  diffAutonomyProfileOverrides,
  resolveAutonomyProfileState,
  sanitizeStudioPrefs,
} = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'shared', 'prefs-schema.mjs')).href);

const { loadStudioPrefs, saveStudioPrefs } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'core', 'daemon', 'prefs-bundle.mjs')).href
);

const { createStudioPrefsRuntime } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'studio-prefs.mjs')).href
);

const {
  AUTONOMY_MENU_ID,
  AUTONOMY_PILL_ID,
  LEGACY_ROW1_NODE_IDS,
  cleanupLegacyRow1Pills,
  createAutonomyPillRuntime,
  resolveAutonomyPillViewModel,
} = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href);

const { createFooterUnifiedRuntime } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'footer-unified.mjs')).href
);

const { OWN_FOOTER_PILL_IDS, OWN_HOST_IDS, OWN_ROW1_PILL_IDS } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'core', 'dom.mjs')).href
);

const { createStudioSettingsRuntime } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'studio-settings.mjs')).href
);

const { renderL1, renderL2Models, renderL2Stream, renderL3ModelsTheme, renderL3OpusGate } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'settings', 'views.mjs')).href
);

const { createMagaKernel } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'core', 'kernel.mjs')).href
);

const { createResumeBannerRuntime } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'resume-banner.mjs')).href
);

const { createOpusGatePillRuntime } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'opus-gate-pill.mjs')).href
);

const { createAutoCompactRuntime } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'auto-compact.mjs')).href
);

const { createAnchorsPillRuntime } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
);

const { createVerifyLandSignalRuntime } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'verify-land-signal.mjs')).href
);

const { isConversationBusy, isHandoffBusy } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'core', 'env.mjs')).href
);

async function withMockDom(dom, fn) {
  const keys = [
    'window',
    'document',
    'location',
    'localStorage',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'CustomEvent',
    'KeyboardEvent',
    'MutationObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'getComputedStyle',
  ];
  const saved = new Map();
  for (const k of keys) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
  }
  try {
    return await fn();
  } finally {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
}

test('Autonomy Profile presets: solo/guarded/fleet map cleanly, preserve user opusGateModel, and seed fleet highWaterPct only from 0', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.autonomyProfile, 'guarded');
  assert.equal('anchorsProposalsEnabled' in DEFAULT_STUDIO_PREFS, false, 'retired anchorsProposalsEnabled removed from schema');
  assert.deepEqual(Object.keys(AUTONOMY_PROFILE_PRESETS).sort(), ['fleet', 'guarded', 'solo']);
  assert.deepEqual([...AUTONOMY_PROFILE_KEYS], [
    'opusGateMode',
    'autoCompactMode',
    'autoCompactTriggers',
    'fleetVerifyMode',
  ]);

  // Guarded matches existing defaults 100% with zero custom overrides
  const defSanitized = sanitizeStudioPrefs({});
  assert.equal(defSanitized.autonomyProfile, 'guarded');
  assert.deepEqual(resolveAutonomyProfileState(defSanitized), {
    baseProfile: 'guarded',
    effectiveProfile: 'guarded',
    isCustom: false,
    overriddenKeys: [],
  });

  // Turning off resumeBannerEnabled or anchorsMode (uniform across presets) does not trigger false Custom badge
  const quietSafety = sanitizeStudioPrefs({ resumeBannerEnabled: false, anchorsMode: 'off' });
  assert.equal(resolveAutonomyProfileState(quietSafety).isCustom, false);

  // Solo patch: Review Gate off, Auto-Compact semi (longTimer only), without clobbering Resume/Anchors kill-switches
  const soloPatch = buildAutonomyProfilePatch('solo', quietSafety);
  assert.equal(soloPatch.autonomyProfile, 'solo');
  assert.equal(soloPatch.opusGateMode, 'off');
  assert.equal(soloPatch.autoCompactMode, 'semi');
  assert.equal(soloPatch.fleetVerifyMode, 'off');
  assert.deepEqual(soloPatch.autoCompactTriggers, { longTimer: true, modelRequest: false, highWater: false });
  assert.equal('anchorsMode' in soloPatch, false, 'switching profile preserves explicit anchorsMode kill-switch');
  assert.equal('resumeBannerEnabled' in soloPatch, false, 'switching profile preserves explicit resume toggle');
  assert.equal('opusGateModel' in soloPatch, false, 'switching profile never clobbers chosen reviewer model');
  assert.equal('autoCompactHighWaterPct' in soloPatch, false);

  // Fleet patch: non-blocking semi review + auto compact + auto verify signal + highWater true, seeds highWaterPct=80 & highWaterTokens=300000 only from 0
  const fleetFromZero = buildAutonomyProfilePatch('fleet', { ...defSanitized, autoCompactHighWaterPct: 0, autoCompactHighWaterTokens: 0 });
  assert.equal(fleetFromZero.autonomyProfile, 'fleet');
  assert.equal(fleetFromZero.opusGateMode, 'semi');
  assert.equal(fleetFromZero.autoCompactMode, 'auto');
  assert.equal(fleetFromZero.fleetVerifyMode, 'auto');
  assert.deepEqual(fleetFromZero.autoCompactTriggers, { longTimer: true, modelRequest: true, highWater: true });
  assert.equal(fleetFromZero.autoCompactHighWaterPct, 80);
  assert.equal(fleetFromZero.autoCompactHighWaterTokens, 300000);

  const fleetFromCustom75 = buildAutonomyProfilePatch('fleet', { ...defSanitized, autoCompactHighWaterPct: 75, autoCompactHighWaterTokens: 250000 });
  assert.equal('autoCompactHighWaterPct' in fleetFromCustom75, false, 'preserves user-chosen non-zero highWaterPct');
  assert.equal('autoCompactHighWaterTokens' in fleetFromCustom75, false, 'preserves user-chosen non-zero highWaterTokens');
});

test('Lossless migration of legacy studio-prefs.json & custom override tracking across daemon and runtime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-autonomy-prefs-'));
  const prefsFile = path.join(dir, 'studio-prefs.json');

  try {
    // 1. Exact-match legacy Solo config (no autonomyProfile field, stale anchorsProposalsEnabled)
    fs.writeFileSync(
      prefsFile,
      JSON.stringify({
        schema: 1,
        opusGateMode: 'off',
        opusGateModel: 'carbon',
        autoCompactMode: 'semi',
        autoCompactTriggers: { longTimer: true, modelRequest: false, highWater: false },
        anchorsMode: 'semi',
        anchorsProposalsEnabled: true,
        resumeBannerEnabled: true,
      }),
      'utf8'
    );
    const loadedSolo = loadStudioPrefs({ studioPrefsFile: prefsFile });
    assert.equal(loadedSolo.autonomyProfile, 'solo');
    assert.equal(loadedSolo.opusGateModel, 'opus');
    assert.equal('anchorsProposalsEnabled' in loadedSolo, false);
    assert.equal(resolveAutonomyProfileState(loadedSolo).isCustom, false);

    // 2. Exact-match legacy Fleet config
    fs.writeFileSync(
      prefsFile,
      JSON.stringify({
        opusGateMode: 'auto',
        autoCompactMode: 'auto',
        autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
        autoCompactHighWaterPct: 85,
        anchorsMode: 'semi',
        resumeBannerEnabled: true,
      }),
      'utf8'
    );
    const loadedFleet = loadStudioPrefs({ studioPrefsFile: prefsFile });
    assert.equal(loadedFleet.autonomyProfile, 'fleet');
    assert.equal(loadedFleet.autoCompactHighWaterPct, 85);
    assert.equal(resolveAutonomyProfileState(loadedFleet).isCustom, false);

    // 3. Mixed legacy custom config -> inferred base 'guarded', preserves ALL custom values, reports isCustom: true
    fs.writeFileSync(
      prefsFile,
      JSON.stringify({
        opusGateMode: 'off',
        opusGateModel: 'carbon',
        autoCompactMode: 'auto',
        autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: false },
        anchorsMode: 'off',
        resumeBannerEnabled: false,
      }),
      'utf8'
    );
    const loadedCustom = loadStudioPrefs({ studioPrefsFile: prefsFile });
    assert.equal(loadedCustom.autonomyProfile, 'guarded');
    assert.equal(loadedCustom.opusGateMode, 'off', 'never silently discards legacy opusGateMode');
    assert.equal(loadedCustom.autoCompactMode, 'auto', 'never silently discards legacy autoCompactMode');
    assert.equal(loadedCustom.anchorsMode, 'off', 'never silently discards legacy anchorsMode');
    assert.equal(loadedCustom.resumeBannerEnabled, false, 'never silently discards legacy resumeBannerEnabled');
    const stCustom = resolveAutonomyProfileState(loadedCustom);
    assert.equal(stCustom.effectiveProfile, 'custom');
    assert.equal(stCustom.isCustom, true);
    assert.deepEqual(stCustom.overriddenKeys.sort(), ['autoCompactMode', 'opusGateMode']);

    // 4. Saving an unrelated field (motionLevel) does NOT clobber custom autonomy overrides
    const saved = saveStudioPrefs({ motionLevel: 'reduced' }, { studioPrefsFile: prefsFile });
    assert.equal(saved.ok, true);
    assert.equal(saved.prefs.motionLevel, 'reduced');
    assert.equal(saved.prefs.opusGateMode, 'off');
    assert.equal(saved.prefs.autoCompactMode, 'auto');
    assert.equal(saved.prefs.anchorsMode, 'off');

    // 5. Daemon replace:true with legacy Solo JSON infers solo cleanly without pre-clobbering to guarded
    const replaced = saveStudioPrefs(
      {
        replace: true,
        prefs: {
          opusGateMode: 'off',
          autoCompactMode: 'semi',
          autoCompactTriggers: { longTimer: true, modelRequest: false, highWater: false },
          anchorsMode: 'semi',
          resumeBannerEnabled: true,
        },
      },
      { studioPrefsFile: prefsFile }
    );
    assert.equal(replaced.prefs.autonomyProfile, 'solo');
    assert.equal(diffAutonomyProfileOverrides(replaced.prefs).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveAutonomyPillViewModel enforces strict priority order, custom dot metadata & busy suppression', () => {
  const basePrefs = sanitizeStudioPrefs({ autonomyProfile: 'guarded' });

  // 1. Reviewing beats everything (resume + review + compact + handoff)
  const vmRev = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: true,
    resume: { available: true, reasonText: 'aborted' },
    review: {
      activeReview: { id: 'sub-1', model: 'opus', calls: 2, outTok: 400, linkedOpen: false, tip: 'reviewing' },
      proposal: { kind: 'risk', reason: 'x' },
    },
    compact: { available: true, request: { id: 'ac1', ctxPct: 62 }, ctxPct: 62 },
    handoff: { enabled: true, compactionCount: 4 },
  });
  assert.equal(vmRev.state, 'reviewing');
  assert.equal(vmRev.reviewing, true);
  assert.equal(vmRev.canDismiss, false);
  assert.equal(vmRev.badgeText, '');

  // 2. Resume beats review / compact / handoff
  const vmRes = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: false,
    resume: { available: true, reasonText: 'Previous run stopped' },
    review: { proposal: { kind: 'risk', reason: 'diff' }, defaultModel: 'opus' },
    compact: { available: true, request: { id: 'ac1', ctxPct: 60 }, ctxPct: 60 },
    handoff: { enabled: true, compactionCount: 3 },
  });
  assert.equal(vmRes.state, 'resume');
  assert.equal(vmRes.tone, 'warn');
  assert.equal(vmRes.canDismiss, true);
  assert.equal(vmRes.dismissTarget, 'resume');
  assert.equal(vmRes.badgeText, '+3', 'shows count of additional ready contextual items');

  // 3. Review beats compact & handoff
  const vmProp = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: false,
    review: { proposal: { kind: 'plan', reason: 'Plan ready', quotaBlocked: false, model: 'carbon' }, defaultModel: 'carbon' },
    compact: { available: true, request: { id: 'ac1', ctxPct: 58 }, ctxPct: 58 },
    handoff: { enabled: true, compactionCount: 3 },
  });
  assert.equal(vmProp.state, 'review');
  assert.equal(vmProp.reviewerModel, 'opus');
  assert.equal(vmProp.dismissTarget, 'review');

  // 3b. verify_land beats compact & handoff while losing to review
  const vmVl = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: true,
    verifyLand: {
      active: true,
      statusKind: 'ready',
      pillLabel: '可合入',
      badgeText: '可合入',
      headline: '工作树 feat/demo 已通过验收',
      hasConflict: false,
    },
    compact: { available: true, request: { id: 'ac1', ctxPct: 58 }, ctxPct: 58 },
    handoff: { enabled: true, compactionCount: 3 },
  });
  assert.equal(vmVl.state, 'verify_land');
  assert.equal(vmVl.tone, 'ready');
  assert.equal(vmVl.iconKind, 'verify_land');
  assert.equal(vmVl.dismissTarget, 'verify_land');
  assert.equal(vmVl.badgeText, '+2');

  // 4. Compact beats handoff and stays available when isBusy=true, isHandoffBusy=false (timer wait)
  const vmAc = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: true,
    isBusy: true,
    isHandoffBusy: false,
    compact: { available: true, request: { id: 'ac1', ctxPct: 64 }, ctxPct: 64 },
    handoff: { enabled: true, compactionCount: 3 },
  });
  assert.equal(vmAc.state, 'compact');
  assert.equal(vmAc.label, '建议压缩 (64%)');
  assert.equal(vmAc.tightLabel, '64%');

  const vmAcBlocked = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: true,
    isBusy: true,
    isHandoffBusy: true,
    compact: { available: true, request: { id: 'ac1', ctxPct: 64 }, ctxPct: 64 },
    handoff: { enabled: false, compactionCount: 0 },
  });
  assert.equal(vmAcBlocked.state, 'idle');

  // 5. Handoff (G >= 3) beats idle
  const vmH = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: false,
    handoff: { enabled: true, compactionCount: 3 },
  });
  assert.equal(vmH.state, 'handoff');
  assert.equal(vmH.label, 'G3 · Handoff');
  assert.equal(vmH.tightLabel, 'G3');

  // 6. Idle profile (badge hidden when no multi-item ready queue)
  const vmIdle0 = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: sanitizeStudioPrefs(buildAutonomyProfilePatch('fleet')),
    isZh: false,
  });
  assert.equal(vmIdle0.state, 'idle');
  assert.equal(vmIdle0.label, 'Fleet');
  assert.equal(vmIdle0.badgeText, '');

  const vmIdleCustom = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: sanitizeStudioPrefs({ ...basePrefs, opusGateMode: 'off' }),
    isZh: true,
  });
  assert.equal(vmIdleCustom.state, 'idle');
  assert.equal(vmIdleCustom.isCustom, true);
  assert.equal(vmIdleCustom.badgeText, '');

  // 7. While conversation is busy/running, unsolicited prompts recede to idle profile (keeping only active reviewing)
  const vmBusySuppressed = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: true,
    isBusy: true,
    resume: { available: true, reasonText: 'aborted' },
    review: { proposal: { kind: 'risk', reason: 'x' }, defaultModel: 'opus' },
    verifyLand: { active: true, statusKind: 'ready', pillLabel: '可合入', headline: 'ready' },
    compact: { available: true, request: { id: 'ac1', ctxPct: 72 }, ctxPct: 72 },
    handoff: { enabled: true, compactionCount: 3 },
  });
  assert.equal(vmBusySuppressed.state, 'idle');
  assert.equal(vmBusySuppressed.label, '护航');

  const vmBusyActiveReview = resolveAutonomyPillViewModel({
    cid: 'c1',
    prefs: basePrefs,
    isZh: true,
    isBusy: true,
    review: {
      activeReview: { id: 'sub-1', model: 'carbon', calls: 1, outTok: 200, linkedOpen: false, tip: 'reviewing' },
      proposal: { kind: 'risk', reason: 'x' },
    },
  });
  assert.equal(vmBusyActiveReview.state, 'reviewing');
});

test('Unified #agy-autonomy-pill DOM invariants, Popover actions, Wave 2 inboxCount event & Row-1 overflow tier downgrade', { skip: skipDom }, async () => {
  assert.deepEqual(Array.from(OWN_ROW1_PILL_IDS), [AUTONOMY_PILL_ID]);
  assert.equal(OWN_FOOTER_PILL_IDS.has(AUTONOMY_PILL_ID), true);
  assert.equal(OWN_HOST_IDS.has(AUTONOMY_PILL_ID), true);
  assert.equal(OWN_HOST_IDS.has(AUTONOMY_MENU_ID), true);

  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div data-lexical-editor="true"></div>
        <div class="agy-composer-footer">
          <div class="left-group">
            <div id="agy-resume-pill">stale-res</div>
            <div id="agy-opus-gate-pill">stale-og</div>
            <div id="agy-auto-compact-pill">stale-ac</div>
            <div id="agy-anchors-pill">stale-anc</div>
            <button id="native-add-ctx" type="button">+</button>
          </div>
          <div class="right-group"><button type="button">Turbo</button><button type="button">Send</button></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-auto-ui-1' }
  );

  await withMockDom(dom, async () => {
    const actionLog = [];
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded', opusGateModel: 'opus' } });
    const mockResume = {
      available: true,
      getSignal: (cid) => (mockResume.available && cid === 'conv-auto-ui-1' ? { available: true, cid, lastIdx: 7, reason: 'error', reasonText: '执行遇到错误', tip: '继续' } : { available: false }),
      triggerResume: (cid, idx) => {
        actionLog.push(['resume', cid, idx]);
        mockResume.available = false;
      },
      dismissResume: (cid) => {
        actionLog.push(['dismiss-resume', cid]);
        mockResume.available = false;
      },
    };
    const mockReview = {
      getSignal: () => ({
        enabled: true,
        mode: studioPrefs.get().opusGateMode,
        defaultModel: studioPrefs.get().opusGateModel,
        activeReview: null,
        proposal: {
          kind: 'risk',
          kindLabel: '高风险变更',
          formattedReason: '涉及核心文件',
          quotaBlocked: false,
          model: studioPrefs.get().opusGateModel,
        },
        computePoolState: (m) => ({
          spec: m === 'codex' ? { shortLabel: 'Codex', poolLabel: 'Codex' } : { shortLabel: 'Opus High', poolLabel: 'Claude' },
          fiveHourPct: m === 'codex' ? null : 65,
          weeklyPct: m === 'codex' ? null : 80,
          quotaBlocked: false,
        }),
      }),
      runReview: (kind, model) => actionLog.push(['review', kind, model]),
      dismissProposal: (cid, prop) => actionLog.push(['dismiss-review', cid, prop?.diffHash || '']),
    };
    const mockCompact = {
      getSignal: () => ({
        available: true,
        request: { id: 'ac-9', ctxPct: 61 },
        ctxPct: 61,
        label: '建议压缩 (61%)',
        tip: '趁热执行 /compact',
        inFlight: false,
      }),
      triggerCompact: (cid, req) => actionLog.push(['compact', cid, req.id]),
      dismissCompact: (cid, req) => actionLog.push(['dismiss-compact', cid, req?.id || '']),
    };
    const mockHandoff = {
      getSignal: () => ({
        enabled: true,
        compactionCount: 3,
        recommended: true,
        repoRoot: '/tmp/repo',
        projectName: 'AGY',
        composerDraft: '',
        nextStep: '',
        inFlight: false,
        feedback: null,
        legacyAnchorsFile: '/tmp/repo/.agents/rules/anchors.local.md',
      }),
      setNextStep: () => {},
      executeHandoff: ({ copyOnly }) => actionLog.push(['handoff', copyOnly ? 'copy' : 'launch']),
      cleanupLegacyAnchors: (cid) => {
        actionLog.push(['cleanup-legacy-anchors', cid]);
        return Promise.resolve(true);
      },
    };

    const rt = createAutonomyPillRuntime({
      studioPrefs,
      resumeController: mockResume,
      reviewController: mockReview,
      compactController: mockCompact,
      handoffController: mockHandoff,
    });
    const footerRt = createFooterUnifiedRuntime();

    try {
      // Mount cleans all 4 stale legacy Row-1 pills
      rt.mount();
      rt.sync();
      for (const legacyId of LEGACY_ROW1_NODE_IDS) {
        assert.equal(document.getElementById(legacyId), null, `legacy node #${legacyId} removed`);
      }

      const leftGroup = document.querySelector('.left-group');
      const nativeAdd = document.getElementById('native-add-ctx');
      const pill = document.getElementById(AUTONOMY_PILL_ID);
      assert.ok(pill);
      assert.equal(pill.tagName, 'DIV');
      assert.equal(pill.getAttribute('data-maga-own'), '1');
      assert.equal(leftGroup.querySelector(':scope > button:first-of-type'), nativeAdd);
      assert.equal(pill.getAttribute('data-state'), 'resume');
      assert.equal(pill.querySelector('.agy-auto-badge')?.textContent, '+3');

      // Open unified popover -> switch profile to Fleet -> switch reviewer model to Carbon -> execute Resume
      pill.getBoundingClientRect = () => ({ left: 20, top: 640, right: 160, bottom: 668, width: 140, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = document.getElementById(AUTONOMY_MENU_ID);
      assert.equal(menu?.getAttribute('data-open'), 'true');
      assert.equal(menu.getAttribute('data-maga-own'), '1');

      menu.querySelector('[data-agy-auto-profile="fleet"]').click();
      assert.equal(studioPrefs.get().autonomyProfile, 'fleet');
      assert.equal(studioPrefs.get().opusGateMode, 'semi');
      assert.equal(studioPrefs.get().autoCompactMode, 'auto');
      assert.equal(studioPrefs.get().autoCompactHighWaterPct, 80);

      menu.querySelector('[data-agy-auto-model="codex"]').click();
      assert.equal(studioPrefs.get().opusGateModel, 'codex');
      assert.equal(menu.getAttribute('data-reviewer-model'), 'codex');

      menu.querySelector('[data-agy-auto-action="resume"]').click();
      assert.deepEqual(actionLog[0], ['resume', 'conv-auto-ui-1', 7]);
      assert.notEqual(menu.getAttribute('data-open'), 'true');

      // Opt-in legacy anchors.local.md cleanup card in popover
      rt.openMenu({ anchorEl: pill });
      const cleanLegacyBtn = menu.querySelector('[data-agy-auto-action="cleanup-legacy-anchors"]');
      assert.ok(cleanLegacyBtn, 'opt-in legacy anchors cleanup action renders when legacyAnchorsFile is present');
      cleanLegacyBtn.click();
      assert.deepEqual(actionLog[1], ['cleanup-legacy-anchors', 'conv-auto-ui-1']);
      rt.closeMenu();

      // Pill × dismiss forwards exact rendered proposal / compactRequest payload
      mockResume.getSignal = () => ({ available: false });
      mockReview.getSignal = () => ({
        enabled: true,
        mode: 'semi',
        defaultModel: 'opus',
        activeReview: null,
        proposal: {
          kind: 'risk',
          diffHash: 'sha-exact-42',
          kindLabel: '高风险变更',
          formattedReason: '涉及核心文件',
          quotaBlocked: false,
          model: 'opus',
        },
        computePoolState: () => ({ spec: { shortLabel: 'Opus High', poolLabel: 'Claude' }, fiveHourPct: 65, weeklyPct: 80, quotaBlocked: false }),
      });
      rt.sync();
      assert.equal(pill.getAttribute('data-state'), 'review');
      pill.querySelector('.agy-auto-dismiss').click();
      assert.deepEqual(actionLog[2], ['dismiss-review', 'conv-auto-ui-1', 'sha-exact-42']);

      mockReview.getSignal = () => ({
        enabled: true,
        mode: 'semi',
        defaultModel: 'opus',
        activeReview: null,
        proposal: null,
        computePoolState: () => ({ spec: { shortLabel: 'Opus High', poolLabel: 'Claude' }, fiveHourPct: 65, weeklyPct: 80, quotaBlocked: false }),
      });
      rt.sync();
      assert.equal(pill.getAttribute('data-state'), 'compact');
      pill.querySelector('.agy-auto-dismiss').click();
      assert.deepEqual(actionLog[3], ['dismiss-compact', 'conv-auto-ui-1', 'ac-9']);

      // Row-1 overflow check in footer-unified downgrades dock tier cleanly when narrow
      const footer = document.querySelector('.agy-composer-footer');
      const rightGroup = footer.querySelector('.right-group');
      footer.getBoundingClientRect = () => ({ width: 380, height: 60, top: 0, left: 0, right: 380, bottom: 60 });
      nativeAdd.getBoundingClientRect = () => ({ width: 28, height: 28, top: 0, left: 0, right: 28, bottom: 28 });
      rightGroup.getBoundingClientRect = () => ({ width: 220, height: 28, top: 0, left: 160, right: 380, bottom: 28 });
      pill.getBoundingClientRect = () => {
        const t = footer.getAttribute('data-agy-dock-tier');
        const w = t === 'icon' ? 32 : t === 'tight' ? 80 : 155;
        return { width: w, height: 28, top: 0, left: 34, right: 34 + w, bottom: 28 };
      };
      footerRt.sync();
      assert.equal(footer.getAttribute('data-agy-dock-tier'), 'tight', 'footer-unified steps down tier to prevent Row-1 overlap');

      // Switching conversation cid closes menu and clears prior chat signals
      rt.openMenu({ anchorEl: pill });
      assert.equal(menu.getAttribute('data-open'), 'true');
      window.history.replaceState({}, '', '/c/conv-auto-ui-2');
      rt.sync();
      assert.notEqual(menu.getAttribute('data-open'), 'true', 'route change closes popover without cross-chat bleed');
    } finally {
      footerRt.dispose();
      rt.dispose();
      studioPrefs.dispose();
    }
  });
});

test('Studio Settings subtraction refactor: L1 top 3-card Profile selector, collapsed Advanced Overrides, Custom badge/reset & denoised L2 pages', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-settings-test' }
  );

  await withMockDom(dom, async () => {
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded', opusGateModel: 'opus' } });
    const settingsRt = createStudioSettingsRuntime({ studioPrefs });
    try {
      settingsRt.sync();
      const root = document.getElementById('agy-maga-settings-root');
      assert.ok(root);

      // 1. Top of L1 renders 3 profile cards (Solo / Guarded / Fleet) with Guarded active and Advanced Overrides collapsed
      const cards = root.querySelectorAll('[data-ms-profile]');
      assert.equal(cards.length, 3);
      assert.equal(root.querySelector('[data-ms-profile="guarded"]').getAttribute('aria-checked'), 'true');
      assert.equal(root.querySelector('[data-ms-action="toggle-autonomy-advanced"]').getAttribute('aria-expanded'), 'false');
      assert.equal(root.querySelector('[data-ms-adv-body="1"]'), null, 'Advanced Overrides is collapsed by default');
      assert.equal(root.querySelector('[data-ms-profile-custom="1"]'), null, 'no custom badge on clean preset');

      // 2. Clicking Solo card applies solo preset atomically
      root.querySelector('[data-ms-profile="solo"]').click();
      assert.equal(studioPrefs.get().autonomyProfile, 'solo');
      assert.equal(studioPrefs.get().opusGateMode, 'off');
      assert.equal(root.querySelector('[data-ms-profile="solo"]').getAttribute('aria-checked'), 'true');

      // 3. Expanding Advanced Overrides exposes fine-grained toggles (and zero retired anchorsProposalsEnabled)
      const tick = () => new Promise((r) => setTimeout(r, 0));
      const fleetSyncCalls = [];
      const prevProjectCall = window.__agProjectCall;
      window.__agProjectCall = async (action, payload) => {
        if (action === 'fleet.plugin.sync' || action === 'syncFleetPlugin') fleetSyncCalls.push(payload);
        return { ok: true };
      };
      try {
        root.querySelector('[data-ms-action="toggle-autonomy-advanced"]').click();
        await tick();
        assert.equal(root.querySelector('[data-ms-action="toggle-autonomy-advanced"]').getAttribute('aria-expanded'), 'true');
        const advBody = root.querySelector('[data-ms-adv-body="1"]');
        assert.ok(advBody);
        assert.equal(advBody.querySelector('[data-ms-key="anchorsProposalsEnabled"]'), null, 'retired Pillar 2 toggle must not exist');

        // 3b. Auto Subagent Delegation (Fleet) toggle defaults ON, syncs remove=true/false, and does not trigger Custom profile badge
        const fleetSw = advBody.querySelector('[data-ms-kind="studio"][data-ms-key="fleetDelegationEnabled"]');
        assert.ok(fleetSw, 'fleetDelegationEnabled switch must render in Advanced Overrides');
        assert.equal(fleetSw.getAttribute('aria-checked'), 'true', 'fleetDelegationEnabled defaults ON');
        fleetSw.click();
        await tick();
        assert.equal(studioPrefs.get().fleetDelegationEnabled, false);
        assert.deepEqual(fleetSyncCalls.at(-1), { remove: true });
        assert.equal(root.querySelector('[data-ms-profile-custom="1"]'), null, 'independent fleet toggle must not trigger Custom badge');
        root.querySelector('[data-ms-kind="studio"][data-ms-key="fleetDelegationEnabled"]').click();
        await tick();
        assert.equal(studioPrefs.get().fleetDelegationEnabled, true);
        assert.deepEqual(fleetSyncCalls.at(-1), { remove: false });

        // 4. Tweaking opusGateMode inside Advanced Overrides surfaces Custom badge & Reset button without losing base profile
        root.querySelector('[data-ms-adv-body="1"] [data-ms-seg-key="opusGateMode"][data-ms-seg-val="semi"]').click();
        await tick();
        assert.equal(studioPrefs.get().autonomyProfile, 'solo');
        assert.equal(studioPrefs.get().opusGateMode, 'semi');
        assert.ok(root.querySelector('[data-ms-profile-custom="1"]'), 'Custom override badge appears on manual tweak');
      } finally {
        window.__agProjectCall = prevProjectCall;
      }

      // 5. Clicking Reset restores Solo preset cleanly
      root.querySelector('[data-ms-action="reset-autonomy-profile"]').click();
      await tick();
      assert.equal(studioPrefs.get().opusGateMode, 'off');
      assert.equal(root.querySelector('[data-ms-profile-custom="1"]'), null);

      // 6. Bilingual ZH rendering check
      document.documentElement.setAttribute('data-ag-ux-lang', 'zh');
      const zhHost = document.createElement('div');
      zhHost.appendChild(
        renderL1(studioPrefs.get(), { modules: {} }, { families: [], executors: [] }, {
          studioPrefs,
          state: { autonomyAdvancedOpen: false },
          L: (zh) => zh,
        })
      );
      assert.match(zhHost.textContent, /自治档位/);
      assert.match(zhHost.textContent, /高级自治覆盖/);
      assert.match(zhHost.textContent, /子代理: 开/);
      assert.match(zhHost.textContent, /模型与协同/);

      // 7. L2 Models & L2 Stream IA layout: drills + 2-way REVIEW_MODELS; FX preview moved to models-theme; zero Carbon/retired toggles
      const l2ModelsHost = document.createElement('div');
      l2ModelsHost.appendChild(renderL2Models(studioPrefs.get(), { families: [], executors: [] }, { studioPrefs, state: { fxStudioTab: 'capsule' }, L: (_zh, en) => en }));
      for (const nav of ['models-opus-gate', 'models-codex', 'models-tiers', 'models-hidden', 'models-theme']) {
        assert.ok(l2ModelsHost.querySelector(`[data-ms-nav="${nav}"]`));
      }
      assert.equal(l2ModelsHost.querySelector('.agy-ms-preview-stage'), null);
      assert.equal(l2ModelsHost.querySelector('[data-ms-seg-key="opusGateModel"][data-ms-seg-val="carbon"]'), null);
      const l3ThemeHost = Object.assign(document.createElement('div'), {});
      l3ThemeHost.appendChild(renderL3ModelsTheme(studioPrefs.get(), { state: { fxStudioTab: 'capsule' }, L: (_zh, en) => en, renderCapsulePreview: (_p, d) => Object.assign((d || document).createElement('div'), { className: 'agy-ms-preview-stage' }) }));
      assert.ok(l3ThemeHost.querySelector('.agy-ms-preview-stage'));
      const l3GateHost = document.createElement('div');
      l3GateHost.appendChild(renderL3OpusGate(studioPrefs.get(), { L: (_zh, en) => en }));
      assert.equal(l3GateHost.querySelector('[data-ms-key="opusGateCarbonFallback"]'), null);
      const l2StreamHost = renderL2Stream(studioPrefs.get(), { modules: { claudeUxCodeFold: true } }, { studioPrefs, L: (_zh, en) => en });
      assert.ok(l2StreamHost.querySelector('[data-ms-nav="stream-auto-compact"]'));
      assert.equal(l2StreamHost.querySelector('[data-ms-key="anchorsProposalsEnabled"], [data-ms-seg-key="anchorsMode"], [data-ms-key="resumeBannerEnabled"]'), null);
    } finally {
      settingsRt.dispose();
      studioPrefs.dispose();
    }
  });
});

test('cleanupLegacyRow1Pills safely returns 0 on null/empty document', () => {
  assert.equal(cleanupLegacyRow1Pills(null), 0);
});

test('Anti-flicker & click-loss regressions: zero MagaKernel flush loop, persistent popover skeleton, Home quota, reset plugin sync & Windows top-bar clamp', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div data-lexical-editor="true"></div>
        <div class="agy-composer-footer">
          <div class="left-group"><button id="native-add-ctx" type="button">+</button></div>
          <div class="right-group"><button type="button">Send</button></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/' }
  );

  await withMockDom(dom, async () => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    const rpcCalls = [];
    window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'opus.status.get' || action === 'getOpusGateStatus') {
        return {
          ok: true,
          quotaState: {
            claude: { fiveHourRemainingPct: 84, weeklyRemainingPct: 62 },
            gemini: { fiveHourRemainingPct: 91, weeklyRemainingPct: 77 },
          },
          proposal: null,
        };
      }
      if (action === 'compact.status.get' || action === 'getAutoCompactStatus') return { ok: true, request: null };
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') return { ok: true, compactionCount: 0 };
      if (action === 'conversation.resumeState.get' || action === 'getResumeState') return { ok: true, interrupted: false };
      return { ok: true };
    };

    const studioPrefs = createStudioPrefsRuntime({
      initialPrefs: { autonomyProfile: 'guarded', opusGateMode: 'off', opusGateModel: 'opus' },
    });
    const kernel = createMagaKernel({ minStreamSyncGapMs: 10, fallbackPollMs: 60000 });
    let autonomyPill = null;
    const onSignalChange = () => {
      if (autonomyPill?.sync?.()) kernel.markDirty('composer', false);
    };
    const resume = createResumeBannerRuntime({ studioPrefs, onStateChange: onSignalChange });
    const review = createOpusGatePillRuntime({ studioPrefs, onStateChange: onSignalChange });
    const compact = createAutoCompactRuntime({ studioPrefs, onStateChange: onSignalChange });
    const handoff = createAnchorsPillRuntime({ studioPrefs, onStateChange: onSignalChange });
    autonomyPill = createAutonomyPillRuntime({
      studioPrefs,
      resumeController: resume,
      reviewController: review,
      compactController: compact,
      handoffController: handoff,
      onPillVisualChange: () => kernel.markDirty('composer', false),
    });

    kernel.register({ id: 'resume-banner', ...resume });
    kernel.register({ id: 'opus-gate-pill', ...review });
    kernel.register({ id: 'auto-compact', ...compact });
    kernel.register({ id: 'anchors-pill', ...handoff });
    kernel.register({ id: 'autonomy-pill', ...autonomyPill });

    try {
      kernel.start();
      await new Promise((r) => setTimeout(r, 40));
      const flushesAfterBoot = kernel.getStats().flushCount;
      // Wait multiple throttle intervals while idle — must NOT spin an infinite composer flush storm
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        kernel.getStats().flushCount,
        flushesAfterBoot,
        'idle autonomy controllers must never re-trigger infinite MagaKernel composer flushes'
      );

      // 1. Open popover on Home '/' (cid === '') -> global quota must already be displayed
      const pill = document.getElementById(AUTONOMY_PILL_ID);
      document.documentElement.style.setProperty('--ag-win-top-bar', '30px');
      Object.defineProperty(window, 'innerHeight', { value: 640, configurable: true });
      pill.getBoundingClientRect = () => ({ left: 24, top: 320, right: 110, bottom: 348, width: 86, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = document.getElementById(AUTONOMY_MENU_ID);
      assert.equal(menu.getAttribute('data-open'), 'true');
      assert.match(menu.querySelector('.agy-am-quota')?.textContent || '', /5h 84%/);

      // Windows top-bar clamping: availAbove = 320 - 40 - 8 = 272 -> --agy-am-max-h <= 272px
      const maxH = parseFloat(menu.style.getPropertyValue('--agy-am-max-h'));
      assert.ok(maxH > 0 && maxH <= 272, `popover max-height (${maxH}px) must stay clear of Windows top bar`);

      // 2. Persistent DOM skeleton identity across repeated syncs & profile/model clicks
      const fleetBtn = menu.querySelector('[data-agy-auto-profile="fleet"]');
      const opusBtn = menu.querySelector('[data-agy-auto-model="opus"]');
      const settingsBtn = menu.querySelector('[data-agy-auto-action="open-settings"]');
      const closeBtn = menu.querySelector('.agy-am-close');

      // Repeated syncs while menu is open must NEVER destroy interactive buttons
      autonomyPill.sync();
      kernel.flush(true);
      autonomyPill.sync();
      assert.equal(menu.querySelector('[data-agy-auto-profile="fleet"]'), fleetBtn);
      assert.equal(menu.querySelector('[data-agy-auto-model="opus"]'), opusBtn);
      assert.equal(menu.querySelector('[data-agy-auto-action="open-settings"]'), settingsBtn);
      assert.equal(menu.querySelector('.agy-am-close'), closeBtn);

      // 3. Reset profile from custom state syncs newly activated opus-gate plugin
      const resetBtn = menu.querySelector('[data-agy-auto-action="reset-profile"]');
      assert.equal(resetBtn.hidden, false, 'Reset button visible when opusGateMode is overridden to off');
      resetBtn.click();
      assert.equal(studioPrefs.get().opusGateMode, 'semi');
      assert.ok(
        rpcCalls.some((c) => c.action === 'opus.plugin.sync' || c.action === 'syncOpusGatePlugin'),
        'reset-profile in popover must sync activated managed plugins'
      );

      // 4. Switching profile & reviewer model updates in-place without tearing down buttons
      fleetBtn.click();
      assert.equal(studioPrefs.get().autonomyProfile, 'fleet');
      assert.equal(menu.querySelector('[data-agy-auto-profile="fleet"]'), fleetBtn);
      opusBtn.click();
      assert.equal(studioPrefs.get().opusGateModel, 'opus');
      assert.equal(menu.querySelector('[data-agy-auto-model="opus"]'), opusBtn);
      assert.match(menu.querySelector('.agy-am-quota')?.textContent || '', /5h 84%/);

      // 5. Escape stops propagation so host composer/modals are not cancelled
      let hostEscReached = false;
      const onBubbleEsc = () => {
        hostEscReached = true;
      };
      document.body.addEventListener('keydown', onBubbleEsc);
      const escEv = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      document.body.dispatchEvent(escEv);
      document.body.removeEventListener('keydown', onBubbleEsc);
      assert.notEqual(menu.getAttribute('data-open'), 'true');
      assert.equal(escEv.defaultPrevented, true);
      assert.equal(hostEscReached, false);

      // 6. CSS anti-flicker containment check
      const css = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'styles', 'autonomy-pill.css'), 'utf8');
      assert.match(css, /#agy-autonomy-menu#agy-autonomy-menu[\s\S]*?contain:\s*layout style\s*!important/);
      assert.match(css, /#agy-autonomy-pill#agy-autonomy-pill[\s\S]*?contain:\s*layout style\s*!important/);
    } finally {
      kernel.dispose();
      studioPrefs.dispose();
    }
  });
});

test('Autonomy Popover defers dynamic card rebuild during active mousedown so clicks are never dropped', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer">
          <div class="left-group"><button id="native-add-ctx" type="button">+</button></div>
          <div class="right-group"><button type="button">Send</button></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-click-guard' }
  );

  await withMockDom(dom, async () => {
    let reasonText = 'initial reason';
    let resumedCount = 0;
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded' } });
    const mockResume = {
      getSignal: (cid) => ({ available: true, cid, lastIdx: 4, reason: 'error', reasonText, tip: 'resume' }),
      triggerResume: () => {
        resumedCount += 1;
      },
    };
    const rt = createAutonomyPillRuntime({ studioPrefs, resumeController: mockResume });
    try {
      rt.sync();
      const pill = document.getElementById(AUTONOMY_PILL_ID);
      pill.getBoundingClientRect = () => ({ left: 20, top: 640, right: 120, bottom: 668, width: 100, height: 28 });
      pill.querySelector('.agy-auto-main').click();

      const menu = document.getElementById(AUTONOMY_MENU_ID);
      const resumeBtn = menu.querySelector('[data-agy-auto-action="resume"]');
      assert.ok(resumeBtn);

      // Simulate pointer pressed down on dynamic card button while background state mutates + syncs
      resumeBtn.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
      reasonText = 'updated background reason mid-click';
      rt.sync();

      // Original button node MUST remain connected until mouseup + click complete
      assert.equal(menu.querySelector('[data-agy-auto-action="resume"]'), resumeBtn);
      assert.equal(resumeBtn.isConnected, true);

      window.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true }));
      resumeBtn.click();
      assert.equal(resumedCount, 1, 'click on dynamic card button must not be dropped by mid-click sync');
    } finally {
      rt.dispose();
      studioPrefs.dispose();
    }
  });
});

test('Autonomy profiles render distinct Pure-DOM SVG icons across pill, popover & settings with high-contrast dark/light accents', { skip: skipDom }, async () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'styles', 'autonomy-pill.css'), 'utf8');
  assert.match(css, /\[data-state="idle"\]\[data-profile="guarded"\][\s\S]*?--agy-auto-accent:\s*#2563EB/i);
  assert.match(css, /:is\(html\[data-ag-theme-mode="dark"\][^)]*\)\s*#agy-autonomy-pill#agy-autonomy-pill\[data-state="idle"\]\[data-profile="guarded"\][\s\S]*?--agy-auto-accent:\s*#60A5FA/i);
  assert.match(css, /:is\(html\[data-ag-theme-mode="dark"\][^)]*\)\s*#agy-autonomy-pill#agy-autonomy-pill\[data-state="idle"\]\[data-profile="fleet"\][\s\S]*?--agy-auto-accent:\s*#A78BFA/i);
  assert.match(css, /:is\(html\[data-ag-theme-mode="dark"\][^)]*\)\s*#agy-autonomy-pill#agy-autonomy-pill\[data-state="idle"\]\[data-profile="solo"\][\s\S]*?--agy-auto-accent:\s*#C7C4BC/i);
  assert.match(css, /#agy-autonomy-pill \.agy-auto-badge\[hidden\]/);

  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN" data-ag-theme-mode="dark"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer">
          <div class="left-group"><button id="native-add-ctx" type="button">+</button></div>
          <div class="right-group"><button type="button">Send</button></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-profile-icons' }
  );

  await withMockDom(dom, async () => {
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded', opusGateModel: 'opus' } });
    const rt = createAutonomyPillRuntime({ studioPrefs });
    try {
      rt.sync();
      const pill = document.getElementById(AUTONOMY_PILL_ID);
      assert.ok(pill);

      // Default idle guarded renders shield SVG
      const getPillIconKind = () => pill.querySelector('.agy-auto-ico svg')?.getAttribute('data-agy-icon');
      assert.equal(getPillIconKind(), 'guarded');

      // Open popover: header status chip + all 3 switcher buttons carry distinct profile SVG icons
      pill.getBoundingClientRect = () => ({ left: 20, top: 640, right: 120, bottom: 668, width: 100, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = document.getElementById(AUTONOMY_MENU_ID);
      assert.equal(menu.querySelector('.agy-am-status-chip svg')?.getAttribute('data-agy-icon'), 'guarded');
      assert.equal(menu.querySelector('[data-agy-auto-profile="solo"] svg')?.getAttribute('data-agy-icon'), 'solo');
      assert.equal(menu.querySelector('[data-agy-auto-profile="guarded"] svg')?.getAttribute('data-agy-icon'), 'guarded');
      assert.equal(menu.querySelector('[data-agy-auto-profile="fleet"] svg')?.getAttribute('data-agy-icon'), 'fleet');

      // Switch across solo -> fleet -> guarded: pill & header icons update in place while buttons keep node identity
      const soloBtn = menu.querySelector('[data-agy-auto-profile="solo"]');
      const fleetBtn = menu.querySelector('[data-agy-auto-profile="fleet"]');
      const guardedBtn = menu.querySelector('[data-agy-auto-profile="guarded"]');

      soloBtn.click();
      assert.equal(getPillIconKind(), 'solo');
      assert.equal(menu.querySelector('.agy-am-status-chip svg')?.getAttribute('data-agy-icon'), 'solo');
      assert.equal(menu.querySelector('[data-agy-auto-profile="solo"]'), soloBtn);
      assert.equal(soloBtn.textContent.trim(), '专注');

      fleetBtn.click();
      assert.equal(getPillIconKind(), 'fleet');
      assert.equal(menu.querySelector('.agy-am-status-chip svg')?.getAttribute('data-agy-icon'), 'fleet');
      assert.equal(menu.querySelector('[data-agy-auto-profile="fleet"]'), fleetBtn);
      assert.equal(fleetBtn.textContent.trim(), '舰队');

      guardedBtn.click();
      assert.equal(getPillIconKind(), 'guarded');
      assert.equal(menu.querySelector('.agy-am-status-chip svg')?.getAttribute('data-agy-icon'), 'guarded');

      // Settings L1 profile cards also carry matching profile SVG icons
      const l1Host = document.createElement('div');
      l1Host.appendChild(
        renderL1(studioPrefs.get(), { modules: {} }, { families: [], executors: [] }, {
          studioPrefs,
          state: { autonomyAdvancedOpen: false },
          L: (zh) => zh,
        })
      );
      assert.equal(l1Host.querySelector('[data-ms-profile="solo"] [data-agy-icon="solo"]') !== null, true);
      assert.equal(l1Host.querySelector('[data-ms-profile="guarded"] [data-agy-icon="guarded"]') !== null, true);
      assert.equal(l1Host.querySelector('[data-ms-profile="fleet"] [data-agy-icon="fleet"]') !== null, true);

      // Dark-mode contextual tone hover/menu-open specificity parity
      assert.match(
        css,
        /:is\(html\[data-ag-theme-mode="dark"\][^)]*\)\s*#agy-autonomy-pill#agy-autonomy-pill\[data-tone="warn"\]:hover[\s\S]*?\[data-tone="compact"\]\[data-menu-open="1"\]/
      );
    } finally {
      rt.dispose();
      studioPrefs.dispose();
    }
  });
});

test('Autonomy Popover keeps Handoff launch/feedback live while editing input and ignores right-click pointer latch', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer">
          <div class="left-group"><button id="native-add-ctx" type="button">+</button></div>
          <div class="right-group"><button id="cancel-btn" data-testid="input-cancel-button" type="button">Stop</button></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-handoff-focus' }
  );

  await withMockDom(dom, async () => {
    let feedback = null;
    let launchCalls = 0;
    let extraReason = 'initial';
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'guarded' } });
    const mockResume = {
      getSignal: () => ({ available: true, cid: 'conv-handoff-focus', lastIdx: 1, reason: 'error', reasonText: extraReason, tip: 'resume' }),
    };
    const mockHandoff = {
      getSignal: () => ({
        enabled: true,
        compactionCount: 3,
        recommended: true,
        repoRoot: '/tmp/repo',
        projectName: 'AGY',
        composerDraft: '',
        nextStep: 'keep going',
        inFlight: false,
        feedback,
      }),
      setNextStep: () => {},
      executeHandoff: () => {
        launchCalls += 1;
      },
    };

    const rt = createAutonomyPillRuntime({ studioPrefs, resumeController: mockResume, handoffController: mockHandoff });
    try {
      const cancelBtn = document.getElementById('cancel-btn');
      cancelBtn.checkVisibility = () => true;
      rt.sync();
      const pill = document.getElementById(AUTONOMY_PILL_ID);
      pill.getBoundingClientRect = () => ({ left: 20, top: 640, right: 120, bottom: 668, width: 100, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = document.getElementById(AUTONOMY_MENU_ID);

      const input = menu.querySelector('.agy-am-input');
      const launchBtn = menu.querySelector('[data-agy-auto-action="handoff-launch"]');
      assert.ok(input && launchBtn);
      assert.equal(launchBtn.disabled, true, 'launch disabled while composer cancel button indicates streaming');

      // Focus input while streaming completes & feedback arrives -> input stays focused, launchBtn enables in-place
      input.focus();
      document.getElementById('cancel-btn')?.remove();
      feedback = { tone: 'ok', text: 'Ready to hand off' };
      rt.sync();

      assert.equal(menu.querySelector('.agy-am-input'), input, 'input node preserved while typing');
      assert.equal(document.activeElement, input, 'input retains focus');
      assert.equal(launchBtn.disabled, false, 'launch button enables in-place when streaming finishes');
      assert.equal(menu.querySelector('.agy-am-feedback')?.textContent, 'Ready to hand off');

      // Cmd+Enter triggers handoff immediately without reopening popover
      input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      assert.equal(launchCalls, 1);

      // Right-click (button: 2) on menu must NOT latch pointerDownInMenu suppression
      input.blur();
      await new Promise((r) => setTimeout(r, 15));
      menu.dispatchEvent(new dom.window.MouseEvent('mousedown', { button: 2, bubbles: true }));
      extraReason = 'updated-after-right-click';
      rt.sync();
      assert.match(menu.textContent || '', /updated-after-right-click/);
    } finally {
      rt.dispose();
      studioPrefs.dispose();
    }
  });
});

test('createVerifyLandSignalRuntime settles on busy->idle, enforces fleetVerifyMode, broadcasts & opens/dismisses cleanly', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer"><div class="left-group"></div><div class="right-group"></div></div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-vl-1' }
  );

  await withMockDom(dom, async () => {
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: buildAutonomyProfilePatch('guarded') });
    let statusPayload = {
      ok: true,
      isLinkedWorktree: true,
      repoRoot: '/tmp/repo',
      worktreePath: '/tmp/repo-wt/feat-vl',
      branch: 'feat/vl',
      baseBranch: 'main',
      headSha: '1111111',
      headShortSha: '1111111',
      dirtyCount: 0,
      ahead: 2,
      behind: 0,
      filesChanged: 2,
      added: 12,
      deleted: 3,
      verificationState: 'passed',
      antiCheatAvailable: true,
      antiCheatPassed: true,
      canLand: true,
      collisions: [],
    };
    const broadcastEvents = [];
    const openEvents = [];
    window.addEventListener('agy:verify-land-status', (ev) => broadcastEvents.push(ev.detail));
    window.addEventListener('agy:open-verify-land-menu', (ev) => openEvents.push(ev.detail));

    let stateChanges = 0;
    const vl = createVerifyLandSignalRuntime({
      studioPrefs,
      onStateChange: () => {
        stateChanges += 1;
      },
      callProject: async (action) => {
        if (action === 'git.worktreeBindings.get' || action === 'getConvWorktreeMap') {
          return {
            ok: true,
            entries: {
              'conv-vl-1': { cid: 'conv-vl-1', worktreePath: '/tmp/repo-wt/feat-vl', repoRoot: '/tmp/repo', branch: 'feat/vl' },
            },
          };
        }
        if (action === 'git.landingStatus.get' || action === 'getTopbarVerifyLandStatus') {
          return statusPayload;
        }
        return { ok: false };
      },
    });

    try {
      // Simulate busy -> idle turn settle -> debounce 800ms -> fetch + broadcast
      vl.write(null, { cid: 'conv-vl-1', running: true, busy: true });
      assert.equal(vl.getSignal('conv-vl-1').active, false);
      vl.write(null, { cid: 'conv-vl-1', running: false, busy: false });
      await new Promise((r) => setTimeout(r, 900));

      const sigReady = vl.getSignal('conv-vl-1');
      assert.equal(sigReady.active, true);
      assert.equal(sigReady.statusKind, 'ready');
      assert.ok(stateChanges >= 1);
      assert.ok(broadcastEvents.some((d) => d.source === 'signal' && d.cid === 'conv-vl-1'));

      // Semi mode (Guarded) suppresses non-colliding failed commits; Auto mode (Fleet) surfaces them
      statusPayload = {
        ...statusPayload,
        headShortSha: '2222222',
        canLand: false,
        verificationState: 'failed',
      };
      await vl.refreshForCid('conv-vl-1', { force: true });
      assert.equal(vl.getSignal('conv-vl-1').active, false, 'guarded semi stays quiet on non-colliding failed branch');

      studioPrefs.applyAutonomyProfile('fleet');
      const sigFleet = vl.getSignal('conv-vl-1');
      assert.equal(sigFleet.active, true, 'fleet auto flags unverified committed branch');
      assert.equal(sigFleet.statusKind, 'blocked');

      // Solo (off) suppresses completely
      studioPrefs.applyAutonomyProfile('solo');
      assert.equal(vl.getSignal('conv-vl-1').active, false);

      // Restore fleet -> test openLandMenu & dismiss + new SHA reset
      studioPrefs.applyAutonomyProfile('fleet');
      assert.equal(vl.openLandMenu('conv-vl-1'), true);
      assert.equal(openEvents.length, 1);
      assert.equal(openEvents[0].branch || openEvents[0].worktreePath, '/tmp/repo-wt/feat-vl');

      vl.dismiss('conv-vl-1');
      assert.equal(vl.getSignal('conv-vl-1').active, false);
      statusPayload = { ...statusPayload, headShortSha: '3333333', canLand: true, verificationState: 'passed' };
      await vl.refreshForCid('conv-vl-1', { force: true });
      assert.equal(vl.getSignal('conv-vl-1').active, true, 'new head SHA clears prior dismiss');
    } finally {
      vl.dispose();
      studioPrefs.dispose();
    }
  });
});

test('createVerifyLandSignalRuntime discards stale in-flight refresh after invalidation and re-runs queued force refresh', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer"><div class="left-group"></div><div class="right-group"></div></div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-vl-race' }
  );

  await withMockDom(dom, async () => {
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: buildAutonomyProfilePatch('fleet') });
    let releaseFirstStatus = null;
    let firstStatusDone = false;
    let statusCalls = 0;
    let worktreeLinked = true;
    const emittedSignals = [];
    window.addEventListener('agy:verify-land-status', (ev) => {
      if (ev.detail?.source === 'signal') emittedSignals.push(ev.detail.status);
    });

    const vl = createVerifyLandSignalRuntime({
      studioPrefs,
      callProject: async (action) => {
        if (action === 'git.worktreeBindings.get' || action === 'getConvWorktreeMap') {
          return {
            ok: true,
            entries: worktreeLinked
              ? { 'conv-vl-race': { cid: 'conv-vl-race', worktreePath: '/tmp/repo-wt/feat-race', repoRoot: '/tmp/repo', branch: 'feat/race' } }
              : {},
          };
        }
        if (action === 'git.landingStatus.get' || action === 'getTopbarVerifyLandStatus') {
          statusCalls += 1;
          if (statusCalls === 1) {
            await new Promise((resolve) => {
              releaseFirstStatus = resolve;
            });
            firstStatusDone = true;
            return {
              ok: true,
              isLinkedWorktree: true,
              repoRoot: '/tmp/repo',
              worktreePath: '/tmp/repo-wt/feat-race',
              branch: 'feat/race',
              baseBranch: 'main',
              headShortSha: 'aaaa111',
              dirtyCount: 0,
              ahead: 1,
              canLand: true,
              verificationState: 'passed',
              collisions: [],
            };
          }
          return {
            ok: true,
            isLinkedWorktree: true,
            repoRoot: '/tmp/repo',
            worktreePath: '/tmp/repo-wt/feat-race',
            branch: 'feat/race',
            baseBranch: 'main',
            headShortSha: 'bbbb222',
            dirtyCount: 0,
            ahead: 2,
            canLand: true,
            verificationState: 'passed',
            collisions: [],
          };
        }
        return { ok: false };
      },
    });

    try {
      // Case 1: In-flight refresh resolves AFTER external null invalidation -> must discard stale pre-land result
      const pendingFirst = vl.refreshForCid('conv-vl-race', { force: true });
      while (!releaseFirstStatus) {
        await new Promise((r) => setTimeout(r, 5));
      }
      worktreeLinked = false;
      window.dispatchEvent(
        new window.CustomEvent('agy:verify-land-status', {
          detail: { cid: 'conv-vl-race', worktreePath: '/tmp/repo-wt/feat-race', status: null, source: 'topbar' },
        })
      );
      releaseFirstStatus();
      const firstResult = await pendingFirst;
      assert.equal(firstStatusDone, true);
      assert.equal(firstResult, null, 'stale in-flight result after null invalidation must be discarded');
      assert.equal(vl.getSignal('conv-vl-race').active, false, 'post-land signal must remain inactive');
      assert.equal(emittedSignals.length, 0, 'stale signal event must not be emitted');

      // Case 2: force refresh while another call is in flight queues and executes cleanly in finally
      statusCalls = 0;
      releaseFirstStatus = null;
      worktreeLinked = true;
      const inFlightCall = vl.refreshForCid('conv-vl-race', { force: true });
      while (!releaseFirstStatus) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const queuedResult = await vl.refreshForCid('conv-vl-race', { force: true });
      assert.equal(queuedResult, null);
      releaseFirstStatus();
      await inFlightCall;
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(statusCalls, 2, 'queued force refresh must re-run in finally');
      assert.equal(emittedSignals.length, 2, 'uninvalidated first and queued follow-up refreshes emit signals');
      assert.equal(emittedSignals.at(-1)?.headShortSha, 'bbbb222', 'latest emitted signal reflects queued follow-up');
      assert.equal(vl.getSignal('conv-vl-race').active, true);
    } finally {
      vl.dispose();
      studioPrefs.dispose();
    }
  });
});

test('Autonomy Pill & Menu render verify_land card, trigger open-verify-land, and support dismiss', { skip: skipDom }, async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer">
          <div class="left-group"><button id="native-add-ctx" type="button">+</button></div>
          <div class="right-group"><button type="button">Send</button></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-vl-menu' }
  );

  await withMockDom(dom, async () => {
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: buildAutonomyProfilePatch('fleet') });
    let active = true;
    let opened = 0;
    const mockVl = {
      getSignal: () =>
        active
          ? {
              active: true,
              cid: 'conv-vl-menu',
              statusKind: 'ready',
              branch: 'feat/vl-menu',
              baseBranch: 'main',
              ahead: 1,
              collisionCount: 0,
              hasConflict: false,
              pillLabel: '可合入',
              badgeText: '可合入',
              headline: '工作树 feat/vl-menu 已通过验收',
              summary: '测试与反作弊通过',
            }
          : { active: false },
      openLandMenu: () => {
        opened += 1;
        return true;
      },
      dismiss: () => {
        active = false;
        return true;
      },
    };
    const rt = createAutonomyPillRuntime({ studioPrefs, verifyLandController: mockVl });
    try {
      rt.sync();
      const pill = document.getElementById(AUTONOMY_PILL_ID);
      assert.equal(pill.getAttribute('data-state'), 'verify_land');
      assert.equal(pill.getAttribute('data-tone'), 'ready');
      pill.getBoundingClientRect = () => ({ left: 20, top: 640, right: 120, bottom: 668, width: 100, height: 28 });
      pill.querySelector('.agy-auto-main').click();

      const menu = document.getElementById(AUTONOMY_MENU_ID);
      assert.ok(menu.querySelector('.agy-am-card.is-ready'), 'renders is-ready verify_land card');
      menu.querySelector('[data-agy-auto-action="open-verify-land"]').click();
      assert.equal(opened, 1, 'clicking Open Verify & Land triggers openLandMenu and closes menu');

      pill.querySelector('.agy-auto-main').click();
      menu.querySelector('[data-agy-auto-action="dismiss-verify-land"]').click();
      assert.equal(active, false);
      assert.equal(pill.getAttribute('data-state'), 'idle');
    } finally {
      rt.dispose();
      studioPrefs.dispose();
    }
  });
});

test('Standing crons & one-shot timer waits stay quiet for alerts while keeping G>=2 handoff pill & launch button enabled', { skip: skipDom }, async () => {
  const cid = 'conv-timer-handoff-1';
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div id="root"><div id="sb-host"></div></div>
      <div data-testid="conversation-view">
        <div data-testid="idle-status-text">Waiting for timer</div>
      </div>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer">
          <div class="left-group"><button id="native-add-ctx" type="button">+</button></div>
          <div class="right-group">
            <button type="button" data-testid="input-cancel-button">Stop</button>
            <button type="button">Send</button>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: `http://127.0.0.1/c/${cid}` }
  );

  await withMockDom(dom, async () => {
    const idleNode = document.querySelector('[data-testid="idle-status-text"]');
    const cancelBtn = document.querySelector('button[data-testid="input-cancel-button"]');
    let idleVisible = false;
    let cancelVisible = false;
    Object.defineProperty(idleNode, 'offsetParent', {
      get: () => (idleVisible ? document.body : null),
      configurable: true,
    });
    Object.defineProperty(cancelBtn, 'offsetParent', {
      get: () => (cancelVisible ? document.body : null),
      configurable: true,
    });

    const summaryMap = {
      [cid]: {
        status: 1,
        notFullyIdle: false,
        killed: false,
        hasRunningSubagents: false,
        hasActiveChildren: false,
        backgroundTaskCount: 1,
        waitingSteps: [],
        stepCount: 42,
      },
    };
    const mockStore = {
      getState: () => ({ trajectorySummaries: { summaries: summaryMap } }),
    };
    document.getElementById('sb-host').__reactFiber$mock = {
      memoizedProps: { store: mockStore },
      return: null,
    };

    // 1. Standing cron (`status: 1, notFullyIdle: false, backgroundTaskCount: 1`): neither busy nor handoff-blocked
    assert.equal(isConversationBusy(cid), false);
    assert.equal(isHandoffBusy(cid), false);

    // 2. One-shot timer wait (`notFullyIdle: true, backgroundTaskCount: 1` + visible idle-status-text):
    //    `isConversationBusy` suppresses resume/review/verifyLand, while `isHandoffBusy` stays false (allowing handoff & compact)!
    summaryMap[cid].notFullyIdle = true;
    idleVisible = true;
    assert.equal(isConversationBusy(cid), true);
    assert.equal(isHandoffBusy(cid), false);

    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: buildAutonomyProfilePatch('fleet') });
    const mockHandoff = {
      getSignal: () => ({
        enabled: true,
        cid,
        compactionCount: 4,
        recommended: true,
        handedOff: false,
        phase: 'EXECUTING',
        ancestors: [{ cid: 'hop-0', title: 'Root', hopIndex: 0 }],
        hopIndex: 1,
        options: { archiveParent: true, retireSchedules: true, syncDocDrift: true },
        activeParentSchedules: [{ taskId: `${cid}/task-1`, summary: 'cron' }],
      }),
    };
    const mockResume = { getSignal: () => ({ available: true, cid, lastIdx: 3, reason: 'canceled', reasonText: 'stop' }) };
    const rt = createAutonomyPillRuntime({
      studioPrefs,
      resumeController: mockResume,
      handoffController: mockHandoff,
    });

    try {
      rt.sync();
      const pill = document.getElementById(AUTONOMY_PILL_ID);
      assert.equal(pill.getAttribute('data-state'), 'handoff', 'handoff pill remains visible during timer wait');
      assert.match(pill.textContent || '', /G4/);

      pill.getBoundingClientRect = () => ({ left: 20, top: 640, right: 120, bottom: 668, width: 100, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = document.getElementById(AUTONOMY_MENU_ID);
      const launchBtn = menu.querySelector('[data-agy-auto-action="handoff-launch"]');
      assert.ok(launchBtn);
      assert.equal(launchBtn.disabled, false, 'handoff launch button stays clickable during timer wait');
      assert.equal(launchBtn.textContent, '一键新建并交接');

      // 3. Active generation (`status: 2` / visible cancel button) blocks handoff button cleanly
      summaryMap[cid].status = 2;
      cancelVisible = true;
      assert.equal(isHandoffBusy(cid), true);
      rt.sync();
      const launchBtnBusy = menu.querySelector('[data-agy-auto-action="handoff-launch"]');
      assert.equal(launchBtnBusy.disabled, true, 'handoff launch button disables while actively generating');
      assert.equal(launchBtnBusy.textContent, '等待回复完成');
    } finally {
      rt.dispose();
      studioPrefs.dispose();
    }
  });
});
