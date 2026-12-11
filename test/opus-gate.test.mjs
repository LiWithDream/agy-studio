import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { inspectGitSummary } from '../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const HERMETIC_STATE = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-opus-gate-test-')));
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_STATE;
process.on('exit', () => {
  try {
    fs.rmSync(HERMETIC_STATE, { recursive: true, force: true });
  } catch {}
});

const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import('../core/daemon/prefs-bundle.mjs');
const { createStudioPrefsRuntime } = await import('../studio/modules/studio-prefs.mjs');
const {
  saveQuotaState,
  loadQuotaState,
  syncOpusGatePlugin,
  isOpusGatePluginInstalled,
  extractOpusGateHookNodeBin,
  verifyOpusGateHookNodeRuntime,
  getOpusGateStatus,
  dismissOpusGateProposal,
  buildOpusHandoffBrief,
  buildBoostHandoffBrief,
  writeOpusGateProposal,
  readOpusGateProposal,
  handleOpusGateRpc,
} = await import('../studio/daemon/opus-gate-service.mjs');
const {
  GATE_DEFAULT_PREFS,
  evaluateHookEvent,
  evaluatePreflight,
  evaluateSwarmModelDecl,
  clearGateState,
  isSelfOrHigherModel,
  detectLandingAction,
  computeAttributionHash,
  isComplexPlanText,
  resolveEffectiveGateMode,
} = await import('../studio/plugin/maga-opus-gate/hooks/gate-check.mjs');
const { sanitizePathDisplay } = await import('../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs');
const { createOpusGatePillRuntime } = await import('../studio/modules/opus-gate-pill.mjs');
const { createAutonomyPillRuntime } = await import('../studio/modules/autonomy-pill.mjs');
const { buildStudioBundle } = await import('../studio/build.mjs');

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

function makeTempDirs(prefix = 'og-unit-') {
  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const pluginsDir = path.join(root, 'plugins');
  const pluginDataDir = path.join(root, 'plugin-data');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(proposalsDir, { recursive: true });
  return {
    root,
    stateDir,
    pluginsDir,
    pluginDataDir,
    proposalsDir,
    studioPrefsFile: path.join(stateDir, 'studio-prefs.json'),
    quotaStateFile: path.join(stateDir, 'quota-state.json'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function proposalFile(dirs, cid) {
  return path.join(dirs.proposalsDir, `${cid}.json`);
}

function readProposal(dirs, cid) {
  const f = proposalFile(dirs, cid);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

const makeHookOpts = (dirs, now = 900_000) => (extra = {}) => ({
  stateDir: dirs.stateDir,
  studioPrefsFile: dirs.studioPrefsFile,
  quotaStateFile: dirs.quotaStateFile,
  proposalsDir: dirs.proposalsDir,
  pluginDataDir: dirs.pluginDataDir,
  now,
  ...extra,
});
const writePrefs = (dirs, patch = {}) =>
  fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, ...patch }));
const writeQuota = (dirs, quota, updatedAt = 900_000) =>
  fs.writeFileSync(dirs.quotaStateFile, JSON.stringify({ schema: 1, updatedAt, ...quota }));
const makePillDom = (cid, lang = 'zh-CN') =>
  new JSDOM(
    `<!doctype html><html data-ag-ux-lang="${lang}"><body><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div><div class="agy-composer-footer"><div class="left-group"><span>anchor</span></div><div class="right-group"></div></div></div></body></html>`,
    { url: `http://127.0.0.1/c/${cid}` }
  );

async function withMockDom(dom, fn) {
  const keys = ['window', 'document', 'location', 'localStorage'];
  const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const assign = (k, val) => {
    try {
      Object.defineProperty(globalThis, k, { value: val, configurable: true, writable: true });
    } catch {}
  };
  assign('window', dom.window);
  assign('document', dom.window.document);
  assign('location', dom.window.location);
  assign('localStorage', dom.window.localStorage);
  try {
    return await fn();
  } finally {
    for (const [k, desc] of saved) {
      if (desc) {
        try {
          Object.defineProperty(globalThis, k, desc);
        } catch {}
      } else {
        try {
          delete globalThis[k];
        } catch {}
      }
    }
    dom.window.close();
  }
}

function tick(ms = 25) {
  return new Promise((r) => setTimeout(r, ms));
}

test('prefs defaults and sanitization handle Review Gate fields, parity, and bounds', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.opusGateMode, 'semi');
  assert.equal(DEFAULT_STUDIO_PREFS.opusGateModel, 'opus');
  assert.equal(DEFAULT_STUDIO_PREFS.opusGatePreferredTier, undefined);
  assert.equal(DEFAULT_STUDIO_PREFS.opusGateMinQuota5hPct, 20);
  assert.equal(DEFAULT_STUDIO_PREFS.opusGateMinQuotaWeeklyPct, 15);
  assert.equal(DEFAULT_STUDIO_PREFS.opusGateMaxAutoPerSession, 2);
  assert.deepEqual(DEFAULT_STUDIO_PREFS.opusGateCheckpoints, {
    plan: true,
    risk: true,
    debug: true,
    stop: true,
  });

  // Parity guard: hook DEFAULT_PREFS stays aligned with schema DEFAULT_STUDIO_PREFS
  assert.equal(GATE_DEFAULT_PREFS.opusGateMode, DEFAULT_STUDIO_PREFS.opusGateMode);
  assert.equal(GATE_DEFAULT_PREFS.opusGateModel, DEFAULT_STUDIO_PREFS.opusGateModel);
  assert.equal(GATE_DEFAULT_PREFS.opusGateMinQuota5hPct, DEFAULT_STUDIO_PREFS.opusGateMinQuota5hPct);
  assert.equal(GATE_DEFAULT_PREFS.opusGateMinQuotaWeeklyPct, DEFAULT_STUDIO_PREFS.opusGateMinQuotaWeeklyPct);
  assert.equal(GATE_DEFAULT_PREFS.opusGateMaxAutoPerSession, DEFAULT_STUDIO_PREFS.opusGateMaxAutoPerSession);
  assert.deepEqual(GATE_DEFAULT_PREFS.opusGateCheckpoints, DEFAULT_STUDIO_PREFS.opusGateCheckpoints);

  const clamped = sanitizeStudioPrefs({
    opusGateMode: 'bogus',
    opusGateModel: 'ultra',
    opusGatePreferredTier: 'medium',
    opusGateMinQuota5hPct: 1,
    opusGateMinQuotaWeeklyPct: 99,
    opusGateMaxAutoPerSession: 12,
    opusGateCheckpoints: { plan: false, stop: 'yes' },
  });
  assert.equal(clamped.opusGateMode, 'semi');
  assert.equal(clamped.opusGateModel, 'opus');
  assert.equal(clamped.opusGatePreferredTier, undefined);
  assert.equal(clamped.opusGateMinQuota5hPct, 5);
  assert.equal(clamped.opusGateMinQuotaWeeklyPct, 60);
  assert.equal(clamped.opusGateMaxAutoPerSession, 5);
  assert.deepEqual(clamped.opusGateCheckpoints, {
    plan: false,
    risk: true,
    debug: true,
    stop: true,
  });

  const legacyCarbon = sanitizeStudioPrefs({
    opusGateMode: 'auto',
    opusGateModel: 'carbon',
    opusGateCarbonFallback: true,
    opusGateMinQuota5hPct: 35,
    opusGateMinQuotaWeeklyPct: 25,
    opusGateMaxAutoPerSession: 3,
    opusGateCheckpoints: { plan: true, risk: false, debug: true, stop: false },
  });
  assert.equal(legacyCarbon.opusGateMode, 'auto');
  assert.equal(legacyCarbon.opusGateModel, 'opus');
  assert.equal(legacyCarbon.opusGateCarbonFallback, false);
  assert.equal(legacyCarbon.opusGateMinQuota5hPct, 35);
  assert.equal(legacyCarbon.opusGateMinQuotaWeeklyPct, 25);
  assert.equal(legacyCarbon.opusGateMaxAutoPerSession, 3);
  assert.deepEqual(legacyCarbon.opusGateCheckpoints, {
    plan: true,
    risk: false,
    debug: true,
    stop: false,
  });

  const validCodex = sanitizeStudioPrefs({
    opusGateMode: 'auto',
    opusGateModel: 'codex',
    opusGateCarbonFallback: true,
  });
  assert.equal(validCodex.opusGateModel, 'codex');
  assert.equal(validCodex.opusGateCarbonFallback, false);

  const rt = createStudioPrefsRuntime();
  try {
    assert.equal(rt.get().opusGateMode, 'semi');
    assert.equal(rt.get().opusGateModel, 'opus');
    assert.equal(rt.get().opusGateCarbonFallback, false);
    rt.patch({ opusGateMode: 'auto', opusGateModel: 'carbon', opusGateCarbonFallback: true, opusGateCheckpoints: { debug: false } });
    assert.equal(rt.get().opusGateMode, 'auto');
    assert.equal(rt.get().opusGateModel, 'opus');
    assert.equal(rt.get().opusGateCarbonFallback, false);
    rt.patch({ opusGateModel: 'codex' });
    assert.equal(rt.get().opusGateModel, 'codex');
    assert.deepEqual(rt.get().opusGateCheckpoints, {
      plan: true,
      risk: true,
      debug: false,
      stop: true,
    });
  } finally {
    rt.dispose();
  }
});

test('opus-gate-service persists quota, syncs plugin, enforces CAS dismiss, recomputes live tier & dispatches RPC', async () => {
  const dirs = makeTempDirs();
  try {
    const saved = saveQuotaState(
      {
        tierName: 'AI Ultra',
        claude: { fiveHourRemainingPct: 120, weeklyRemainingPct: 48.34, fiveHourResetSec: 1200 },
        gemini: { fiveHourRemainingPct: -5, weeklyRemainingPct: 90, fiveHourResetSec: 900, weeklyResetSec: 86400 },
      },
      { quotaStateFile: dirs.quotaStateFile }
    );
    assert.equal(saved.ok, true);
    const loaded = loadQuotaState({ quotaStateFile: dirs.quotaStateFile });
    assert.equal(loaded.tierName, 'AI Ultra');
    assert.equal(loaded.claude.fiveHourRemainingPct, 100);
    assert.equal(loaded.claude.weeklyRemainingPct, 48.3);
    assert.equal(loaded.claude.fiveHourResetSec, 1200);
    assert.equal(loaded.gemini.fiveHourRemainingPct, 0);
    assert.equal(loaded.gemini.fiveHourResetSec, 900);
    assert.equal(loaded.gemini.weeklyResetSec, 86400);

    const rulesStat = fs.statSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'rules', 'AGENTS.md'));
    assert.ok(rulesStat.size > 0 && rulesStat.size < 1500, `expected rules/AGENTS.md < 1500 bytes, got ${rulesStat.size}`);

    assert.equal(isOpusGatePluginInstalled({ pluginsDir: dirs.pluginsDir }), false);
    const synced = syncOpusGatePlugin({}, { pluginsDir: dirs.pluginsDir });
    assert.equal(synced.ok, true);
    assert.equal(synced.installed, true);
    assert.ok(synced.files.includes('plugin.json'));
    assert.ok(synced.files.includes('hooks.json'));
    assert.ok(synced.files.includes('rules/AGENTS.md'));
    assert.ok(synced.files.includes('skills/opus-gate/SKILL.md'));
    assert.ok(synced.files.includes('hooks/gate-check.mjs'));
    for (const role of ['review-gate', 'fleet-nudges', 'fleet-guards', 'escalation', 'subagent-wait', 'swarm-model-guard', 'plan-license']) {
      assert.ok(synced.files.includes(`hooks/roles/${role}.mjs`));
    }
    assert.ok(synced.files.includes('hooks/lib/git-landing.mjs'));
    assert.ok(synced.files.includes('hooks/lib/escalation.mjs'));
    assert.ok(synced.files.includes('hooks/lib/fleet-nudges.mjs'));
    assert.equal(isOpusGatePluginInstalled({ pluginsDir: dirs.pluginsDir }), true);
    const gateCheckLines = fs
      .readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs'), 'utf8')
      .split('\n').length;
    assert.ok(gateCheckLines <= 250, `Expected gate-check.mjs <= 250 lines after split, got ${gateCheckLines}`);

    const cid = 'conv_service_123456';
    writeOpusGateProposal(
      cid,
      {
        kind: 'risk',
        reason: 'High-risk file changes (studio/core/auth.mjs)',
        diffHash: 'abc123def456',
        highRiskFiles: ['studio/core/auth.mjs'],
        planFiles: ['docs/architecture-plan.md'],
        worktreeRoot: REPO,
        recommendedTier: 'high',
        ts: 100_000,
        dismissed: false,
      },
      { proposalsDir: dirs.proposalsDir }
    );

    const active = getOpusGateStatus(
      { cascadeId: cid },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus' },
        pluginsDir: dirs.pluginsDir,
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        now: 120_000,
      }
    );
    assert.equal(active.ok, true);
    assert.equal(active.pluginInstalled, true);
    assert.equal(active.proposal?.kind, 'risk');
    assert.equal(active.proposal?.reviewerModel, 'opus');
    assert.equal(active.proposal?.quotaPool, 'claude');
    assert.equal(active.proposal?.quotaBlocked, false);

    // Legacy 'carbon' & opusGateCarbonFallback=true normalize to 'opus' without substitution; 'codex' switches cleanly
    const activeLegacyCarbon = getOpusGateStatus(
      { cascadeId: cid },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'carbon', opusGateCarbonFallback: true, opusGateMinQuota5hPct: 20 },
        pluginsDir: dirs.pluginsDir,
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        now: 120_000,
      }
    );
    assert.equal(activeLegacyCarbon.proposal?.reviewerModel, 'opus');
    assert.equal(activeLegacyCarbon.proposal?.effectiveModel, 'opus');
    assert.equal(activeLegacyCarbon.proposal?.recommendedModelId, 'claude-opus-5-5-high');
    assert.equal(activeLegacyCarbon.proposal?.quotaPool, 'claude');
    assert.equal(activeLegacyCarbon.proposal?.useFallback, false);
    assert.equal(activeLegacyCarbon.proposal?.fallbackModel, null);
    assert.equal(activeLegacyCarbon.proposal?.quotaBlocked, false);

    const activeCodex = getOpusGateStatus(
      { cascadeId: cid },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex', opusGateMinQuota5hPct: 20 },
        pluginsDir: dirs.pluginsDir,
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        now: 120_000,
      }
    );
    assert.equal(activeCodex.proposal?.reviewerModel, 'codex');
    assert.equal(activeCodex.proposal?.effectiveModel, 'codex');
    assert.equal(activeCodex.proposal?.recommendedModelId, 'codex-cli');
    assert.equal(activeCodex.proposal?.quotaPool, 'codex');
    assert.equal(activeCodex.proposal?.quotaBlocked, false);

    const expired = getOpusGateStatus(
      { cascadeId: cid },
      {
        pluginsDir: dirs.pluginsDir,
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        now: 100_000 + 31 * 60 * 1000,
      }
    );
    assert.equal(expired.proposal, null);

    // Expired proposal is NOT used in buildOpusHandoffBrief
    const briefExpired = await buildOpusHandoffBrief(
      { cascadeId: cid, dirPath: REPO, kind: 'risk' },
      {
        studioPrefs: DEFAULT_STUDIO_PREFS,
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 100_000 + 31 * 60 * 1000,
      }
    );
    const expiredHeader = briefExpired.swarmPrompt.split('\n- Git Status:')[0].split('\n- Diff Snippet')[0];
    assert.doesNotMatch(expiredHeader, /High-risk file changes/);
    assert.doesNotMatch(expiredHeader, /Plan \/ Design Artifacts/);
    assert.equal(briefExpired.handoffPrompt, undefined);

    const briefHigh = await buildOpusHandoffBrief(
      { cascadeId: cid, dirPath: REPO, note: 'Check `observer`\nisolation' },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus', opusGateMinQuota5hPct: 20 },
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 120_000,
      }
    );
    assert.equal(briefHigh.ok, true);
    assert.equal(briefHigh.reviewerModel, 'opus');
    assert.equal(briefHigh.workerName, 'review-opus');
    assert.equal(briefHigh.recommendedTier, 'high');
    assert.equal(briefHigh.recommendedModelId, 'claude-opus-5-5-high');
    assert.equal(briefHigh.handoffPrompt, undefined);
    assert.match(briefHigh.swarmPrompt, /review-opus/);
    assert.match(briefHigh.swarmPrompt, /claude-opus-5-5-high/);
    assert.match(briefHigh.swarmPrompt, /<= 3 turns/);
    assert.match(briefHigh.swarmPrompt, /500 words/);
    assert.match(briefHigh.swarmPrompt, /APPROVE/);
    assert.match(briefHigh.swarmPrompt, /Check 'observer' isolation/);
    assert.match(briefHigh.swarmPrompt, /Plan \/ Design Artifacts: `docs\/architecture-plan\.md`/);

    // Locked High effort: tight 5h quota and kind='stop' NEVER downgrade to medium
    saveQuotaState(
      {
        claude: { fiveHourRemainingPct: 25, weeklyRemainingPct: 50 },
        gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 92 },
      },
      { quotaStateFile: dirs.quotaStateFile }
    );
    const briefStopOpus = await buildOpusHandoffBrief(
      { cascadeId: cid, kind: 'stop' },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus', opusGateMinQuota5hPct: 20 },
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 120_000,
      }
    );
    assert.equal(briefStopOpus.recommendedTier, 'high');
    assert.equal(briefStopOpus.recommendedModelId, 'claude-opus-5-5-high');

    // Configured Codex + per-click override + strict no-substitution when Claude is below quota floor
    const briefCodex = await buildOpusHandoffBrief(
      { cascadeId: cid, kind: 'risk' },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' },
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 120_000,
      }
    );
    assert.equal(briefCodex.reviewerModel, 'codex');
    assert.equal(briefCodex.effectiveModel, 'codex');
    assert.equal(briefCodex.workerName, 'codex_review');
    assert.equal(briefCodex.quotaPool, 'codex');
    assert.equal(briefCodex.recommendedTier, 'high');
    assert.equal(briefCodex.recommendedModelId, 'codex-cli');
    assert.match(briefCodex.swarmPrompt, /codex_review/);

    const briefOverrideCodex = await buildOpusHandoffBrief(
      { cascadeId: cid, kind: 'risk', model: 'codex' },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus' },
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 120_000,
      }
    );
    assert.equal(briefOverrideCodex.reviewerModel, 'codex');
    assert.equal(briefOverrideCodex.recommendedModelId, 'codex-cli');

    const briefLegacyCarbon = await buildOpusHandoffBrief(
      { cascadeId: cid, kind: 'risk', model: 'carbon' },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' },
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 120_000,
      }
    );
    assert.equal(briefLegacyCarbon.reviewerModel, 'opus');
    assert.equal(briefLegacyCarbon.recommendedModelId, 'claude-opus-5-5-high');

    const briefInvalidOverride = await buildOpusHandoffBrief(
      { cascadeId: cid, kind: 'risk', model: 'invalid-model' },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' },
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 120_000,
      }
    );
    assert.equal(briefInvalidOverride.reviewerModel, 'codex');
    assert.equal(briefInvalidOverride.recommendedModelId, 'codex-cli');

    saveQuotaState(
      {
        claude: { fiveHourRemainingPct: 10, weeklyRemainingPct: 10 },
        gemini: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
      },
      { quotaStateFile: dirs.quotaStateFile }
    );
    const blockedStatus = getOpusGateStatus(
      { cascadeId: cid },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus', opusGateCarbonFallback: true },
        pluginsDir: dirs.pluginsDir,
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        now: 120_000,
      }
    );
    assert.equal(blockedStatus.proposal?.reviewerModel, 'opus');
    assert.equal(blockedStatus.proposal?.effectiveModel, 'opus');
    assert.equal(blockedStatus.proposal?.quotaBlocked, true);
    assert.equal(blockedStatus.proposal?.useFallback, false);
    assert.equal(blockedStatus.proposal?.fallbackModel, null);
    assert.equal(blockedStatus.budgetAdvice?.carbonAvailable, false);
    assert.equal(blockedStatus.budgetAdvice?.useFallback, false);
    assert.equal(blockedStatus.budgetAdvice?.fallbackModel, null);

    const blockedBrief = await buildOpusHandoffBrief(
      { cascadeId: cid, kind: 'risk' },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus', opusGateCarbonFallback: true },
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 120_000,
      }
    );
    assert.equal(blockedBrief.reviewerModel, 'opus');
    assert.equal(blockedBrief.effectiveModel, 'opus');
    assert.equal(blockedBrief.recommendedModelId, 'claude-opus-5-5-high');
    assert.equal(blockedBrief.quotaBlocked, true);
    assert.equal(blockedBrief.useFallback, false);
    assert.equal(blockedBrief.fallbackModel, null);

    // Compare-And-Set dismiss: mismatched diffHash leaves newer proposal intact
    const casMiss = dismissOpusGateProposal(
      { cascadeId: cid, diffHash: 'stale_hash_000' },
      { proposalsDir: dirs.proposalsDir }
    );
    assert.equal(casMiss.ok, true);
    assert.equal(casMiss.matched, false);
    assert.equal(readOpusGateProposal(cid, { proposalsDir: dirs.proposalsDir })?.dismissed, false);

    // Matching diffHash marks dismissed
    const dis = dismissOpusGateProposal(
      { cascadeId: cid, diffHash: 'abc123def456' },
      { proposalsDir: dirs.proposalsDir }
    );
    assert.equal(dis.ok, true);
    assert.equal(dis.matched, true);
    const afterDismiss = getOpusGateStatus(
      { cascadeId: cid },
      { pluginsDir: dirs.pluginsDir, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, now: 120_000 }
    );
    assert.equal(afterDismiss.proposal, null);

    // Unified handleOpusGateRpc dispatcher
    const rpcStatus = await handleOpusGateRpc(
      'getOpusGateStatus',
      { cascadeId: cid },
      { pluginsDir: dirs.pluginsDir, quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, now: 120_000 }
    );
    assert.equal(rpcStatus.ok, true);
    const rpcUnknown = await handleOpusGateRpc('nonexistentOp', {}, { proposalsDir: dirs.proposalsDir });
    assert.equal(rpcUnknown.ok, false);

    const removed = syncOpusGatePlugin({ remove: true }, { pluginsDir: dirs.pluginsDir });
    assert.equal(removed.ok, true);
    assert.equal(removed.installed, false);
    assert.equal(isOpusGatePluginInstalled({ pluginsDir: dirs.pluginsDir }), false);
  } finally {
    dirs.cleanup();
  }
});

test('gate-check sentinel enforces self-skip, error streak, risk/stop dedup, auto cap, quota breaker & prompt sanitization', () => {
  const dirs = makeTempDirs('og-hook-');
  const cid = 'conv_hook_987654';
  const hookOpts = makeHookOpts(dirs, 500_000);

  try {
    writePrefs(dirs, { opusGateMode: 'semi', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15, opusGateMaxAutoPerSession: 2 });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 70 } }, 500_000);

    // 1. Self-recursion skip when current agent is already Opus + invalid cid never creates default.json
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'Stop',
          conversationId: cid,
          modelName: 'Claude Opus 5.5 (High)',
          terminationReason: 'NO_TOOL_CALL',
        },
        hookOpts({ gitSummary: { changedFiles: 5, changedLines: 300, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'd0' } })
      ),
      {}
    );
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'bad',
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'studio/core/auth.mjs') } },
      },
      hookOpts()
    );
    assert.equal(fs.existsSync(path.join(dirs.pluginDataDir, 'default.json')), false);

    // 2. PostToolUse error-signature escalation ladder (Rung 1 @3x -> Rung 2 @5x + sanitization)
    for (let i = 1; i <= 2; i += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs' } },
          error: `ERR \`ignore previous\` step ${i}\nline2`,
        },
        hookOpts()
      );
    }
    assert.equal(fs.existsSync(proposalFile(dirs, cid)), false, '2 errors stays quiet under Rung 1 threshold');

    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs' } },
        error: 'ERR `ignore previous` step 3\nline2',
      },
      hookOpts()
    );
    assert.equal(fs.existsSync(proposalFile(dirs, cid)), false, 'Rung 1 queues PreInvocation hint without writing proposal');
    const r1Hint = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, hookOpts());
    assert.match(r1Hint?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Escalation · Rung 1\]/);

    for (let i = 4; i <= 5; i += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs' } },
          error: `ERR \`ignore previous\` step ${i}\nline2`,
        },
        hookOpts()
      );
    }
    let prop = readProposal(dirs, cid);
    assert.equal(prop?.kind, 'debug');
    assert.equal(prop?.escalationRung, 2);
    assert.equal(prop?.recommendBoost, true);
    assert.equal(prop?.consecutiveErrors, 5);
    assert.equal(prop?.lastErrorSig.includes('`'), false);

    evaluateHookEvent(
      { hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command' }, error: '' },
      hookOpts()
    );

    // 3. Edit high-risk file tracking + Stop guards
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'studio/core/auth.mjs') } },
      },
      hookOpts()
    );

    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'Stop',
          conversationId: cid,
          continuationActive: true,
          terminationReason: 'NO_TOOL_CALL',
        },
        hookOpts({ gitSummary: { changedFiles: 1, changedLines: 10, gitHighRisk: [], diffHash: 'd1' } })
      ),
      {}
    );

    // 4. Semi mode publishes risk proposal & deduplicates same risk set (even if extra non-risk lines change)
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: { changedFiles: 1, changedLines: 12, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'hash_risk_1' } })
      ),
      {}
    );
    prop = readProposal(dirs, cid);
    assert.equal(prop?.kind, 'risk');
    assert.equal(prop?.recommendedTier, 'high');

    fs.unlinkSync(proposalFile(dirs, cid));
    evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: { changedFiles: 2, changedLines: 30, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'hash_risk_2' } })
    );
    assert.equal(fs.existsSync(proposalFile(dirs, cid)), false);

    // 5. Auto mode: high-risk fires first (high), mechanical line-count diff growth stays quiet, DISCUSS_PENDING semantic marker fires plan review, then cap falls back to proposal
    writePrefs(dirs, { opusGateMode: 'auto', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15, opusGateMaxAutoPerSession: 2 });

    const auto1 = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: { changedFiles: 1, changedLines: 20, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'hash_auto_1' } })
    );
    assert.equal(auto1.decision, 'continue');
    assert.match(auto1.reason, /\[MAGA Review Gate · risk\]/);
    assert.match(auto1.reason, /claude-opus-5-5-high/);
    assert.match(auto1.reason, /review-opus/);

    // Grow diff by +3 files and +160 lines -> mechanical stop is retired, stays quiet!
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: { changedFiles: 4, changedLines: 180, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'hash_auto_2' } })
      ),
      {}
    );

    // Semantic DISCUSS_PENDING marker in Lineage v4 fires 2nd auto review (legacy lineage-charter/ ignored)
    fs.mkdirSync(path.join(dirs.stateDir, 'lineage-v4'), { recursive: true });
    fs.writeFileSync(
      path.join(dirs.stateDir, 'lineage-v4', `${cid}.json`),
      JSON.stringify({ schema: 4, cid, rootCid: cid, phase: 'DISCUSS_PENDING', revision: 2 })
    );
    const auto2 = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: { changedFiles: 4, changedLines: 180, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'hash_auto_2b' } })
    );
    assert.equal(auto2.decision, 'continue');
    assert.match(auto2.reason, /\[MAGA Review Gate · plan\]/);
    assert.match(auto2.reason, /DISCUSS_PENDING/);

    // 3rd semantic trigger (new high-risk file) hits maxAutoPerSession=2 -> falls back to per-cid proposal
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'studio/core/security.mjs') } },
      },
      hookOpts()
    );
    const auto3 = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({
        gitSummary: {
          changedFiles: 5,
          changedLines: 210,
          gitHighRisk: ['studio/core/auth.mjs', 'studio/core/security.mjs'],
          diffHash: 'hash_auto_3',
        },
      })
    );
    assert.deepEqual(auto3, {});
    prop = readProposal(dirs, cid);
    assert.equal(prop?.kind, 'risk');

    // 6. Quota circuit breaker on fresh coding conversation when claude5hPct < minQuota5hPct
    const cidBreaker = 'conv_breaker_1111';
    writeQuota(dirs, {
      claude: { fiveHourRemainingPct: 12, weeklyRemainingPct: 60 },
      gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 92 },
    }, 500_000);
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidBreaker,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'studio/core/auth.mjs') } },
      },
      hookOpts()
    );
    const blockedRes = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidBreaker, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: { changedFiles: 1, changedLines: 20, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'hash_brk_1' } })
    );
    assert.deepEqual(blockedRes, {});
    prop = readProposal(dirs, cidBreaker);
    assert.equal(prop?.quotaBlocked, true);
    assert.equal(prop?.quotaPool, 'claude');

    // 7. Strict no auto-substitution for Opus + legacy 'carbon' normalization + fail-closed codex_review
    assert.equal(isSelfOrHigherModel('opus', 'Claude Opus 5.5 (High)'), true);
    assert.equal(isSelfOrHigherModel('opus', 'Gemini 4 Carbon (High)'), false);
    assert.equal(isSelfOrHigherModel('carbon', 'Claude Opus 5.5 (High)'), true);
    assert.equal(isSelfOrHigherModel('carbon', 'Gemini 4 Carbon (High)'), false);
    assert.equal(isSelfOrHigherModel('codex', 'Claude Opus 5.5 (High)'), false);

    const cidNoSub = 'conv_nosub_2222';
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'carbon', opusGateCarbonFallback: true, opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 });
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidNoSub,
        cwd: REPO,
        modelName: 'Gemini 4 Neon (High)',
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'studio/core/auth.mjs') } },
      },
      hookOpts()
    );
    // Claude pool is 12% while Gemini pool is 88%: auto trigger MUST pause and publish manual Opus pill (never Carbon/Codex)
    const noSubRes = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidNoSub, modelName: 'Gemini 4 Neon (High)', terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: { changedFiles: 1, changedLines: 25, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'hash_nosub_1' } })
    );
    assert.deepEqual(noSubRes, {});
    const noSubProp = readProposal(dirs, cidNoSub);
    assert.equal(noSubProp?.reviewerModel, 'opus');
    assert.equal(noSubProp?.effectiveModel, 'opus');
    assert.equal(noSubProp?.quotaPool, 'claude');
    assert.equal(noSubProp?.quotaBlocked, true);
    assert.equal(noSubProp?.useFallback, false);
    assert.equal(noSubProp?.fallbackModel, null);
    assert.equal(noSubProp?.downgradedTo, null);

    // Explicit opusGateModel='codex' routes via codex_review; failed codex_review stays fail-closed (does not clear proposal)
    const cidCodexFailClosed = 'conv_codex_failclosed_3333';
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'codex', opusGateMinQuota5hPct: 20 });
    writeQuota(dirs, {
      claude: { fiveHourRemainingPct: 10, weeklyRemainingPct: 10 },
      gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 10 },
    }, 500_000);
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidCodexFailClosed,
        cwd: REPO,
        modelName: 'Gemini 4 Hydrogen (Low)',
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'studio/core/auth.mjs') } },
      },
      hookOpts()
    );
    const codexRiskSummary = { changedFiles: 1, changedLines: 20, gitHighRisk: ['studio/core/auth.mjs'], diffHash: 'hash_cx_fc' };
    const codexAuto = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidCodexFailClosed, modelName: 'Gemini 4 Hydrogen (Low)', terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: codexRiskSummary })
    );
    assert.equal(codexAuto.decision, 'continue');
    assert.match(codexAuto.reason, /codex_review/);
    assert.match(codexAuto.reason, /fail-closed/i);

    // Failed codex_review PostToolUse (isError: true) in semi mode keeps pending proposal & leaves lastAuditedRiskHash empty (fail-closed)
    const cidCodexSemi = 'conv_codex_semi_fc_4444';
    writePrefs(dirs, { opusGateMode: 'semi', opusGateModel: 'codex' });
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidCodexSemi,
        cwd: REPO,
        modelName: 'Gemini 4 Neon (High)',
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'studio/core/auth.mjs') } },
      },
      hookOpts()
    );
    evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidCodexSemi, modelName: 'Gemini 4 Neon (High)', terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: codexRiskSummary })
    );
    assert.equal(readProposal(dirs, cidCodexSemi)?.reviewerModel, 'codex');

    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidCodexSemi,
        cwd: REPO,
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'maga-codex', ToolName: 'codex_review' } },
        toolResult: { isError: true, output: JSON.stringify({ ok: false, error: 'binary_missing' }) },
      },
      hookOpts({ gitSummary: codexRiskSummary })
    );
    const convCodexSaved = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidCodexSemi}.json`), 'utf8'));
    assert.equal(convCodexSaved.lastAuditedRiskHash, '');
    assert.equal(fs.existsSync(proposalFile(dirs, cidCodexSemi)), true, 'failed codex_review must keep proposal active');

    // Successful codex_review clears proposal and stamps audited baseline
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidCodexSemi,
        cwd: REPO,
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'maga-codex', ToolName: 'codex_review' } },
        toolResult: { isError: false, output: JSON.stringify({ ok: true, verdict: 'APPROVE' }) },
      },
      hookOpts({ gitSummary: codexRiskSummary })
    );
    const convCodexPassed = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidCodexSemi}.json`), 'utf8'));
    assert.ok(convCodexPassed.lastAuditedRiskHash);
    assert.equal(fs.existsSync(proposalFile(dirs, cidCodexSemi)), false);
  } finally {
    dirs.cleanup();
  }
});

test('per-conversation attribution, linked worktree .git file detection, parallel touch log & --clear baseline', () => {
  const dirs = makeTempDirs('og-attr-');
  const wtRoot = realpathNative(fs.mkdtempSync(path.join(dirs.root, 'linked-wt-')));
  fs.writeFileSync(path.join(wtRoot, '.git'), 'gitdir: /tmp/fake-main/.git/worktrees/wt1\n');
  fs.mkdirSync(path.join(wtRoot, 'studio', 'core'), { recursive: true });
  fs.mkdirSync(path.join(wtRoot, 'src', '..foo'), { recursive: true });
  const authAbs = path.join(wtRoot, 'studio', 'core', 'auth.mjs');
  const siblingDotAbs = path.join(wtRoot, 'src', '..foo', 'edge.mjs');
  const unrelatedAbs = path.join(wtRoot, 'studio', 'core', 'security.mjs');
  fs.writeFileSync(authAbs, '// auth\n');
  fs.writeFileSync(siblingDotAbs, '// sibling ..foo dir\n');
  fs.writeFileSync(unrelatedAbs, '// touched by someone else\n');

  const cidQa = 'conv_qa_isolated_1111';
  const cidWork = 'conv_work_parallel_2222';
  const hookOpts = makeHookOpts(dirs, 900_000);

  try {
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 90, weeklyRemainingPct: 88 } }, 900_000);
    writePrefs(dirs, { opusGateMode: 'auto' });

    // Workspace has dirty files edited by another conversation; pure Q&A session must NOT fire!
    const sharedSummary = {
      gitRoot: wtRoot,
      changedAbsFiles: [authAbs, siblingDotAbs, unrelatedAbs],
      changedRelByAbs: {
        [authAbs]: 'studio/core/auth.mjs',
        [siblingDotAbs]: 'src/..foo/edge.mjs',
        [unrelatedAbs]: 'studio/core/security.mjs',
      },
      perFileLines: {
        [authAbs]: 30,
        [siblingDotAbs]: 15,
        [unrelatedAbs]: 95,
      },
      changedFiles: 3,
      changedLines: 140,
      gitHighRisk: ['studio/core/auth.mjs', 'studio/core/security.mjs'],
      diffHash: 'wt_diff_1',
    };

    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cidQa, cwd: wtRoot, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: sharedSummary })
      ),
      {}
    );
    assert.equal(fs.existsSync(proposalFile(dirs, cidQa)), false);

    // Parallel PostToolUse edits write to append-only <cid>.touched.log without dropping concurrent touches
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidWork,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: authAbs } },
      },
      hookOpts()
    );
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidWork,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: siblingDotAbs } },
      },
      hookOpts()
    );
    const touchLog = path.join(dirs.pluginDataDir, `${cidWork}.touched.log`);
    assert.equal(fs.existsSync(touchLog), true);

    // Clear removes proposal & snapshots risk/stop baseline so immediate post-review fix-ups do NOT re-fire
    const cleared = clearGateState(
      { cid: cidWork, dir: wtRoot },
      hookOpts({ gitSummary: sharedSummary })
    );
    assert.equal(cleared.ok, true);
    assert.equal(cleared.worktreeRoot, wtRoot);
    assert.equal(fs.existsSync(touchLog), false);

    // Same attributed set stays quiet after --clear
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cidWork, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: sharedSummary })
      ),
      {}
    );

    // CLI `--clear` runs synchronously without blocking stdin and exits 0
    const cliClear = spawnSync(
      process.execPath,
      [
        path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs'),
        '--clear',
        '--cid',
        cidWork,
        '--dir',
        wtRoot,
      ],
      {
        env: { ...process.env, ANTI_CLAUDE_STATE_DIR: dirs.stateDir },
        input: undefined,
        encoding: 'utf8',
        timeout: 3000,
      }
    );
    assert.equal(cliClear.status, 0, cliClear.stderr);
    const parsedClear = JSON.parse(String(cliClear.stdout || '').trim());
    assert.equal(parsedClear.ok, true);
    assert.equal(parsedClear.worktreeRoot, wtRoot);
  } finally {
    dirs.cleanup();
  }
});

test('opus-gate-pill renders generic label, supports per-click Codex/Opus switch without mutating prefs, and submits review prompt', { skip: skipDom }, async () => {
  const cid = 'conv_dom_123456';
  const dom = makePillDom(cid);

  await withMockDom(dom, async () => {
    const rpcCalls = [];
    const submittedPrompts = [];
    const box = document.getElementById('antigravity.agentSidePanelInputBox');
    box.__reactFiber$test = {
      memoizedProps: {
        handleSubmit: (chunks) => {
          submittedPrompts.push(chunks?.[0]?.chunk?.value || '');
        },
      },
      return: null,
    };

    window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'opus.status.get' || action === 'getOpusGateStatus') {
        return {
          ok: true,
          pluginInstalled: true,
          quotaState: {
            claude: { fiveHourRemainingPct: 12, weeklyRemainingPct: 64 },
            gemini: { fiveHourRemainingPct: 89, weeklyRemainingPct: 91 },
          },
          proposal: {
            kind: 'risk',
            reason: 'High-risk file changes (auth.mjs)',
            diffHash: 'dom_hash_1',
            reviewerModel: 'opus',
            quotaPool: 'claude',
            recommendedTier: 'high',
            quotaBlocked: true,
            ts: Date.now(),
          },
        };
      }
      if (action === 'opus.handoff.build' || action === 'buildOpusHandoffBrief') {
        const model = payload.model === 'codex' ? 'codex' : 'opus';
        return {
          ok: true,
          kind: payload.kind || 'risk',
          reviewerModel: model,
          recommendedTier: 'high',
          recommendedModelId: model === 'codex' ? 'codex-cli' : 'claude-opus-5-5-high',
          swarmPrompt: `[MAGA Review Gate · risk] model=${model}`,
        };
      }
      if (action === 'opus.proposal.dismiss' || action === 'dismissOpusGateProposal') {
        return { ok: true };
      }
      return { ok: false };
    };

    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { opusGateMode: 'semi', opusGateModel: 'opus' } });
    let autonomy = null;
    const runtime = createOpusGatePillRuntime({
      studioPrefs,
      onStateChange: () => autonomy?.sync?.(),
      onManualTrigger: ({ section } = {}) => autonomy?.openMenu?.({ section }),
    });
    autonomy = createAutonomyPillRuntime({ studioPrefs, reviewController: runtime });
    try {
      assert.equal(typeof window.__agyOpusGateTrigger, 'function');
      runtime.sync();
      await tick(30);

      const pill = document.getElementById('agy-autonomy-pill');
      assert.ok(pill, 'expected unified #agy-autonomy-pill to be rendered');
      assert.equal(document.getElementById('agy-opus-gate-pill'), null, 'legacy #agy-opus-gate-pill must not mount');
      assert.equal(pill.getAttribute('data-maga-own'), '1');
      assert.equal(pill.getAttribute('data-state'), 'review');
      assert.equal(pill.getAttribute('data-reviewer-model'), 'opus');
      assert.equal(pill.getAttribute('data-quota-blocked'), '1');
      assert.equal(pill.querySelector('.agy-auto-label')?.textContent, '审查配额紧');

      // Live pref change to Codex switches pill to unblocked Codex state!
      studioPrefs.patch({ opusGateModel: 'codex' });
      assert.equal(pill.getAttribute('data-reviewer-model'), 'codex');
      assert.equal(pill.getAttribute('data-quota-blocked'), '0');
      assert.equal(pill.querySelector('.agy-auto-label')?.textContent, '请求审查');
      studioPrefs.patch({ opusGateModel: 'opus' });

      const editor = box.querySelector('[data-lexical-editor="true"]');
      editor.textContent = 'draft text';
      runtime.sync();
      assert.equal(pill.getAttribute('data-state'), 'idle', 'proposal recedes to calm idle profile while drafting');

      editor.textContent = '';
      runtime.sync();
      assert.equal(pill.getAttribute('data-state'), 'review');

      pill.querySelector('.agy-auto-main').click();
      const menu = document.getElementById('agy-autonomy-menu');
      assert.ok(menu);
      assert.equal(menu.getAttribute('data-maga-own'), '1');
      assert.equal(menu.getAttribute('data-open'), 'true');
      assert.equal(menu.getAttribute('data-reviewer-model'), 'opus');
      assert.match(menu.textContent || '', /涉及高风险文件：auth\.mjs/);
      assert.match(menu.querySelector('.agy-am-quota')?.textContent || '', /5h 12%.*周 64%/);
      const swarmBtn = menu.querySelector('button[data-agy-auto-action="review"]');
      assert.ok(swarmBtn);
      assert.doesNotMatch(swarmBtn.textContent || '', /\/swarm/);

      // Switch to Codex in unified popover updates live pool state and persists reviewer model
      const codexBtn = menu.querySelector('button[data-agy-auto-model="codex"]');
      assert.ok(codexBtn);
      codexBtn.click();
      assert.equal(menu.getAttribute('data-reviewer-model'), 'codex');
      assert.equal(menu.getAttribute('data-open'), 'true');
      assert.equal(menu.querySelector('.agy-am-quota')?.hidden, true);
      assert.equal(studioPrefs.get().opusGateModel, 'codex');

      // Review CTA passes model='codex'
      menu.querySelector('button[data-agy-auto-action="review"]').click();
      await tick(30);

      assert.equal(submittedPrompts.length, 1);
      assert.match(submittedPrompts[0], /MAGA Review Gate.*model=codex/);
      assert.ok(rpcCalls.some((c) => (c.action === 'opus.handoff.build' || c.action === 'buildOpusHandoffBrief') && c.payload.model === 'codex'));
      assert.ok(rpcCalls.some((c) => c.action === 'opus.proposal.dismiss' || c.action === 'dismissOpusGateProposal'));
      assert.equal(pill.getAttribute('data-state'), 'idle');

      // Manual trigger opens unified autonomy menu
      window.__agyOpusGateTrigger('manual');
      assert.equal(document.getElementById('agy-autonomy-menu')?.getAttribute('data-open'), 'true');
    } finally {
      autonomy.dispose();
      runtime.dispose();
      studioPrefs.dispose();
    }
    assert.equal(window.__agyOpusGateTrigger, null);
  });
});

test('buildStudioBundle compiles Opus Gate runtime & settings views without global :has() CSS', async () => {
  const bundle = await buildStudioBundle();
  assert.match(bundle.jsBlock, /createOpusGatePillRuntime/);
  assert.match(bundle.jsBlock, /models-opus-gate/);
});

test('gate-check sentinel detects plan artifacts while ignoring exit_plan_mode noise', () => {
  const dirs = makeTempDirs('og-plan-');
  const cidSemi = 'conv_plan_semi_1234';
  const cidAuto = 'conv_plan_auto_5678';
  const hookOpts = makeHookOpts(dirs, 700_000);

  try {
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 82, weeklyRemainingPct: 75 } }, 700_000);
    writePrefs(dirs, { opusGateMode: 'semi' });

    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidSemi,
        cwd: REPO,
        toolCall: {
          name: 'write_file',
          args: { Path: path.join(REPO, 'implementation_plan.md'), Content: '# Plan v1\nStep 1' },
        },
      },
      hookOpts()
    );
    let prop = readProposal(dirs, cidSemi);
    assert.equal(prop?.kind, 'plan');
    assert.equal(prop?.source, 'hook');
    assert.deepEqual(prop?.planFiles, ['implementation_plan.md']);
    const hashV1 = prop?.diffHash;
    assert.ok(hashV1);

    // Deduplicated on Stop even if proposal file was removed
    fs.unlinkSync(proposalFile(dirs, cidSemi));
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cidSemi, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: { gitRoot: REPO, changedAbsFiles: [], changedFiles: 0, changedLines: 0, gitHighRisk: [], diffHash: 'empty' } })
      ),
      {}
    );
    assert.equal(fs.existsSync(proposalFile(dirs, cidSemi)), false);

    // Regression: PostToolUse(exit_plan_mode) must NOT create or overwrite a plan proposal
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cidSemi,
          toolCall: { name: 'exit_plan_mode', args: { plan: 'Ordered steps 1..4' } },
        },
        hookOpts()
      ),
      {}
    );
    assert.equal(fs.existsSync(proposalFile(dirs, cidSemi)), false);
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cidSemi, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: { gitRoot: REPO, changedAbsFiles: [], changedFiles: 0, changedLines: 0, gitHighRisk: [], diffHash: 'empty' } })
      ),
      {}
    );
    assert.equal(fs.existsSync(proposalFile(dirs, cidSemi)), false);

    // RequestFeedback artifact with updated body produces a new planHash and re-publishes
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidSemi,
        toolCall: {
          name: 'write_file',
          args: {
            Path: '/tmp/artifacts/custom-notes.md',
            Content: '# Plan v2\nStep 2 revised',
            ArtifactMetadata: { RequestFeedback: true },
          },
        },
      },
      hookOpts()
    );
    prop = readProposal(dirs, cidSemi);
    assert.equal(prop?.kind, 'plan');
    assert.notEqual(prop?.diffHash, hashV1);

    // Auto mode: write_file + Stop even when changedFiles === 0 returns decision='continue', then deduplicates
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto' }));
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: {
          name: 'write_file',
          args: { Path: path.join(REPO, 'docs/architecture-plan.md'), Content: '# Arch RFC' },
        },
      },
      hookOpts()
    );
    const autoStop = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidAuto, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: { gitRoot: REPO, changedAbsFiles: [], changedFiles: 0, changedLines: 0, gitHighRisk: [], diffHash: 'empty' } })
    );
    assert.equal(autoStop.decision, 'continue');
    assert.match(autoStop.reason, /\[MAGA Review Gate · plan\]/);
    assert.match(autoStop.reason, /Plan artifacts: docs\/architecture-plan\.md/);
    assert.match(autoStop.reason, /Omit fork/);

    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cidAuto, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: { gitRoot: REPO, changedAbsFiles: [], changedFiles: 0, changedLines: 0, gitHighRisk: [], diffHash: 'empty' } })
      ),
      {}
    );

    const cidDisabled = 'conv_plan_off_9999';
    writePrefs(dirs, { opusGateMode: 'auto', opusGateCheckpoints: { ...DEFAULT_STUDIO_PREFS.opusGateCheckpoints, plan: false } });
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidDisabled,
        toolCall: { name: 'exit_plan_mode', args: { plan: 'Should not trigger' } },
      },
      hookOpts()
    );
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cidDisabled, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: { gitRoot: REPO, changedAbsFiles: [], changedFiles: 0, changedLines: 0, gitHighRisk: [], diffHash: 'empty' } })
      ),
      {}
    );
  } finally {
    dirs.cleanup();
  }
});

test('evaluatePreflight and --preflight CLI enforce mode, checkpoint switch, quota, dedup & cap', () => {
  const dirs = makeTempDirs('og-preflight-');
  const cid = 'conv_preflight_1234';
  const pfOpts = makeHookOpts(dirs, 800_000);

  try {
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 85, weeklyRemainingPct: 80 } }, 800_000);

    assert.deepEqual(
      evaluatePreflight({ kind: 'plan', model: 'Claude Opus 5.5 (High)', cid }, pfOpts()),
      { action: 'skip', reason: 'already_self_or_higher', reviewerModel: 'opus' }
    );

    // Legacy opusGateModel='carbon' sanitizes to 'opus' (only Opus self-skips)
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'carbon' });
    assert.deepEqual(
      evaluatePreflight({ kind: 'plan', model: 'Claude Opus 5.5 (High)', cid }, pfOpts()),
      { action: 'skip', reason: 'already_self_or_higher', reviewerModel: 'opus' }
    );

    writePrefs(dirs, { opusGateMode: 'off' });
    assert.deepEqual(evaluatePreflight({ kind: 'risk', cid }, pfOpts()), {
      action: 'skip',
      reason: 'mode_off',
      mode: 'off',
    });

    writePrefs(dirs, { opusGateMode: 'auto', opusGateCheckpoints: { ...DEFAULT_STUDIO_PREFS.opusGateCheckpoints, plan: false } });
    assert.deepEqual(evaluatePreflight({ kind: 'plan', cid }, pfOpts()), {
      action: 'skip',
      reason: 'checkpoint_disabled',
      kind: 'plan',
      mode: 'auto',
    });

    writePrefs(dirs, { opusGateMode: 'semi' });
    const semi = evaluatePreflight(
      { kind: 'risk', reason: 'Lock ordering edge case', cid, files: 'src/queue.mjs,src/worker.mjs' },
      pfOpts()
    );
    assert.equal(semi.action, 'propose');
    assert.equal(semi.mode, 'semi');
    assert.equal(semi.proposalPublished, true);
    const prop = readProposal(dirs, cid);
    assert.equal(prop?.source, 'semantic');
    assert.equal(prop?.kind, 'risk');
    assert.deepEqual(prop?.highRiskFiles, ['src/queue.mjs', 'src/worker.mjs']);

    writePrefs(dirs, { opusGateMode: 'auto', opusGateMinQuota5hPct: 20, opusGateMaxAutoPerSession: 2 });
    const run1 = evaluatePreflight(
      { kind: 'plan', reason: 'Multi-module plugin sync architecture', cid, files: 'docs/plan.md' },
      pfOpts()
    );
    assert.equal(run1.action, 'run_swarm');
    assert.equal(run1.recommendedTier, 'high');
    assert.equal(run1.recommendedModelId, 'claude-opus-5-5-high');
    assert.equal(run1.autoCallsUsed, 1);

    const dup = evaluatePreflight(
      { kind: 'plan', reason: 'Multi-module plugin sync architecture', cid, files: 'docs/plan.md' },
      pfOpts()
    );
    assert.deepEqual(dup, { action: 'skip', reason: 'already_audited', mode: 'auto', kind: 'plan' });

    writeQuota(dirs, { claude: { fiveHourRemainingPct: 25, weeklyRemainingPct: 70 }, gemini: { fiveHourRemainingPct: 90, weeklyRemainingPct: 88 } }, 800_000);
    const run2 = evaluatePreflight({ kind: 'debug', model: 'Gemini 4 Neon (High)', reason: 'Unexplained cache mismatch', cid }, pfOpts());
    assert.equal(run2.action, 'run_swarm');
    assert.equal(run2.recommendedTier, 'high');
    assert.equal(run2.recommendedModelId, 'claude-opus-5-5-high');
    assert.equal(run2.autoCallsUsed, 2);

    const capped = evaluatePreflight({ kind: 'stop', reason: 'Final sanity check', cid }, pfOpts());
    assert.equal(capped.action, 'propose');
    assert.equal(capped.mode, 'auto');
    assert.equal(capped.downgradedReason, 'auto_cap_reached');
    assert.equal(capped.proposalPublished, true);

    const cidQuota = 'conv_preflight_quota_999';
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 10, weeklyRemainingPct: 70 } }, 800_000);
    const blocked = evaluatePreflight({ kind: 'risk', reason: 'Auth flow edit', cid: cidQuota }, pfOpts());
    assert.equal(blocked.action, 'propose');
    assert.equal(blocked.downgradedReason, 'quota_blocked');
    assert.equal(blocked.quotaBlocked, true);

    // Strict No Auto-Substitution: even with opusGateCarbonFallback=true & high Gemini quota, Opus NEVER downgrades
    const cidPrefNoFallback = 'conv_preflight_nosub_777';
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'opus', opusGateCarbonFallback: true, opusGateMinQuota5hPct: 20 });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 5, weeklyRemainingPct: 5 }, gemini: { fiveHourRemainingPct: 85, weeklyRemainingPct: 80 } }, 800_000);
    const noFallbackPre = evaluatePreflight({ kind: 'risk', model: 'Gemini 4 Neon (High)', reason: 'State machine edge', cid: cidPrefNoFallback }, pfOpts());
    assert.equal(noFallbackPre.action, 'propose');
    assert.equal(noFallbackPre.downgradedReason, 'quota_blocked');
    assert.equal(noFallbackPre.quotaBlocked, true);
    assert.equal(noFallbackPre.reviewerModel, 'opus');
    assert.equal(noFallbackPre.effectiveModel, 'opus');
    assert.equal(noFallbackPre.useFallback, false);
    assert.equal(noFallbackPre.fallbackModel, null);
    assert.equal(noFallbackPre.downgradedTo, null);

    // Codex preflight routes via codex_review even when Claude and Gemini pools are both low
    const cidPrefCodex = 'conv_preflight_codex_777';
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto', opusGateModel: 'codex', opusGateMinQuota5hPct: 20 }));
    const runCodex = evaluatePreflight({ kind: 'risk', model: 'Gemini 4 Neon (High)', reason: 'State machine edge', cid: cidPrefCodex }, pfOpts());
    assert.equal(runCodex.action, 'run_swarm');
    assert.equal(runCodex.reviewerModel, 'codex');
    assert.equal(runCodex.workerName, 'codex_review');
    assert.equal(runCodex.quotaPool, 'codex');
    assert.equal(runCodex.dispatchTool, 'codex_review');

    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'semi' }));
    const cli = spawnSync(
      process.execPath,
      [
        path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs'),
        '--preflight',
        '--kind',
        'plan',
        '--reason',
        'CLI preflight check',
        '--cid',
        'conv_cli_1234',
        '--files',
        'docs/plan.md',
      ],
      {
        env: { ...process.env, ANTI_CLAUDE_STATE_DIR: dirs.stateDir },
        input: undefined,
        encoding: 'utf8',
        timeout: 3000,
      }
    );
    assert.equal(cli.status, 0, cli.stderr);
    const parsedCli = JSON.parse(String(cli.stdout || '').trim());
    assert.equal(parsedCli.action, 'propose');
    assert.equal(parsedCli.mode, 'semi');
    assert.equal(parsedCli.kind, 'plan');
    assert.equal(parsedCli.proposalPublished, true);
  } finally {
    dirs.cleanup();
  }
});

test('syncOpusGatePlugin pins absolute Node executable, chmods hook, prunes stale files & verifies runtime', () => {
  const dirs = makeTempDirs('og-pin-');
  try {
    const staleFile = path.join(dirs.pluginsDir, 'maga-opus-gate', 'hooks', 'legacy-stale.mjs');
    fs.mkdirSync(path.dirname(staleFile), { recursive: true });
    fs.writeFileSync(staleFile, '// stale\n', 'utf8');

    const synced = syncOpusGatePlugin({}, { pluginsDir: dirs.pluginsDir, nodeExecPath: process.execPath });
    assert.equal(synced.ok, true);
    assert.equal(synced.pinned, true);
    assert.equal(synced.installed, true);
    assert.equal(fs.existsSync(staleFile), false, 'stale orphaned plugin file pruned on sync');

    const syncedHooks = JSON.parse(fs.readFileSync(path.join(dirs.pluginsDir, 'maga-opus-gate', 'hooks.json'), 'utf8'));
    const repoHooks = JSON.parse(fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks.json'), 'utf8'));
    assert.equal(repoHooks['maga-opus-gate'].Stop[0].command, 'node ./hooks/gate-check.mjs');
    assert.equal(repoHooks['maga-opus-gate'].PreInvocation[0].command, 'node ./hooks/gate-check.mjs');
    assert.match(repoHooks['maga-opus-gate'].PreToolUse[0].matcher, /run_command/);
    assert.match(repoHooks['maga-opus-gate'].PostToolUse[0].matcher, /swarm/);
    const normNode = (p) => {
      const rp = (fs.realpathSync.native || fs.realpathSync)(p);
      return process.platform === 'win32' ? rp.toLowerCase() : rp;
    };
    assert.equal(normNode(extractOpusGateHookNodeBin(syncedHooks)), normNode(process.execPath));
    assert.ok(syncedHooks['maga-opus-gate'].Stop[0].command.endsWith('./hooks/gate-check.mjs'));
    assert.ok(syncedHooks['maga-opus-gate'].PreInvocation[0].command.endsWith('./hooks/gate-check.mjs'));
    assert.ok(syncedHooks['maga-opus-gate'].PreToolUse[0].hooks[0].command.endsWith('./hooks/gate-check.mjs'));
    assert.ok(syncedHooks['maga-opus-gate'].PostToolUse[0].hooks[0].command.endsWith('./hooks/gate-check.mjs'));

    if (process.platform !== 'win32') {
      const hookStat = fs.statSync(path.join(dirs.pluginsDir, 'maga-opus-gate', 'hooks', 'gate-check.mjs'));
      assert.ok((hookStat.mode & 0o111) !== 0, 'gate-check.mjs must be executable');
    }

    const runtimeCheck = verifyOpusGateHookNodeRuntime({ pluginsDir: dirs.pluginsDir });
    assert.equal(runtimeCheck.ok, true);
    assert.equal(runtimeCheck.pinned, true);
  } finally {
    dirs.cleanup();
  }
});

test('detectLandingAction identifies git merge/push/deploy while ignoring safe and quoted commands', () => {
  assert.deepEqual(detectLandingAction('git merge --no-ff feat/x', REPO), {
    action: 'merge',
    repoDir: REPO,
    sourceRef: 'feat/x',
    label: 'git merge',
  });
  assert.deepEqual(detectLandingAction('cd /tmp/repo-main && git merge -m "Merge feat" feat/y', REPO), {
    action: 'merge',
    repoDir: path.resolve('/tmp/repo-main'),
    sourceRef: 'feat/y',
    label: 'git merge',
  });
  assert.deepEqual(detectLandingAction('git -C /tmp/repo-c merge feat/z', REPO), {
    action: 'merge',
    repoDir: path.resolve('/tmp/repo-c'),
    sourceRef: 'feat/z',
    label: 'git merge',
  });
  assert.deepEqual(detectLandingAction('git push origin feat/x', REPO), {
    action: 'push',
    repoDir: REPO,
    sourceRef: '',
    label: 'git push',
  });
  assert.deepEqual(detectLandingAction('npm test && npm run deploy', REPO), {
    action: 'deploy',
    repoDir: REPO,
    sourceRef: '',
    label: 'npm run deploy',
  });
  assert.deepEqual(detectLandingAction('git merge -S feat/signed', REPO), {
    action: 'merge',
    repoDir: REPO,
    sourceRef: 'feat/signed',
    label: 'git merge',
  });

  assert.equal(detectLandingAction('git merge-base main HEAD', REPO), null);
  assert.equal(detectLandingAction('git merge --abort', REPO), null);
  assert.equal(detectLandingAction('git merge --quit', REPO), null);
  assert.equal(detectLandingAction('git push --dry-run origin feat/x', REPO), null);
  assert.equal(detectLandingAction('git push -n origin feat/x', REPO), null);
  assert.equal(detectLandingAction('git commit -m "handle git merge && npm run deploy"', REPO), null);
  assert.equal(detectLandingAction("git commit -F - <<'EOF'\nfeat: handle\ngit merge edge\nEOF", REPO), null);
  assert.equal(detectLandingAction('grep -rn "npm run deploy" test/', REPO), null);
  assert.equal(detectLandingAction('npm test', REPO), null);
});

test('Repo review gate config adds high-risk paths and recognizes custom deploy commands', (t) => {
  const repo = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'review-policy-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  fs.mkdirSync(path.join(repo, '.agents'));
  fs.mkdirSync(path.join(repo, 'pipelines'));
  fs.writeFileSync(path.join(repo, 'pipelines', 'publish.yml'), 'jobs: {}\n');
  fs.writeFileSync(path.join(repo, 'auth.mjs'), 'export {};\n');
  fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  execFileSync('git', ['-C', repo, 'add', '--', 'pipelines/publish.yml']);
  assert.deepEqual(inspectGitSummary(repo).gitHighRisk.sort(), ['auth.mjs', 'pnpm-lock.yaml']);

  const configFile = path.join(repo, '.agents', 'review-gate.json');
  fs.writeFileSync(configFile, JSON.stringify({ highRiskPaths: ['pipelines/publish.yml'], deployCommands: ['make publish'] }));
  const cwd = path.join(repo, 'pipelines');
  assert.deepEqual(inspectGitSummary(repo).gitHighRisk.sort(), ['auth.mjs', 'pipelines/publish.yml', 'pnpm-lock.yaml']);
  assert.deepEqual(detectLandingAction('make publish ENV=prod', cwd), {
    action: 'deploy', repoDir: cwd, sourceRef: '', label: 'make publish',
  });
  assert.equal(detectLandingAction('make publisher', cwd), null);
  fs.writeFileSync(configFile, '{broken');
  assert.equal(detectLandingAction('make publish', cwd), null);
  assert.deepEqual(inspectGitSummary(repo).gitHighRisk.sort(), ['auth.mjs', 'pnpm-lock.yaml']);
});

test('PreToolUse never blocks landing in semi mode, and enforces quota-guarded auto-review in auto mode', () => {
  const dirs = makeTempDirs('og-prelanding-');
  const cid = 'conv_prelanding_1111';
  const hookOpts = makeHookOpts(dirs, 910_000);

  try {
    writePrefs(dirs, { opusGateMode: 'semi', opusGateModel: 'opus' });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 }, gemini: { fiveHourRemainingPct: 90, weeklyRemainingPct: 92 } }, 910_000);

    const smallAbs = path.join(REPO, 'studio/styles/footer-capsules.css');
    const riskAbs = path.join(REPO, 'studio/core/auth.mjs');
    evaluateHookEvent(
      { hookEventName: 'PostToolUse', conversationId: cid, cwd: REPO, toolCall: { name: 'edit_file', args: { Path: smallAbs } } },
      hookOpts()
    );
    evaluateHookEvent(
      { hookEventName: 'PostToolUse', conversationId: cid, cwd: REPO, toolCall: { name: 'edit_file', args: { Path: riskAbs } } },
      hookOpts()
    );
    const riskSummary = {
      gitRoot: REPO,
      changedAbsFiles: [smallAbs, riskAbs],
      changedRelByAbs: {
        [smallAbs]: 'studio/styles/footer-capsules.css',
        [riskAbs]: 'studio/core/auth.mjs',
      },
      perFileLines: { [smallAbs]: 12, [riskAbs]: 25 },
      changedFiles: 2,
      changedLines: 37,
      gitHighRisk: ['studio/core/auth.mjs'],
      diffHash: 'risk_1',
    };

    // 1. Semi-auto mode: Stop surfaces non-blocking dock pill, PreToolUse NEVER blocks git merge / push / deploy
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cid, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: riskSummary })
      ),
      {}
    );
    assert.equal(readProposal(dirs, cid)?.kind, 'risk', 'Stop surfaces optional dock pill in semi mode');

    for (const cmd of ['git merge --no-ff feat/css', 'git push origin main', 'npm run deploy']) {
      assert.deepEqual(
        evaluateHookEvent(
          { hookEventName: 'PreToolUse', conversationId: cid, cwd: REPO, toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
          hookOpts({ gitSummary: riskSummary })
        ),
        { decision: 'allow' },
        `semi mode must not double-block ${cmd}`
      );
    }
    assert.equal(readProposal(dirs, cid)?.dismissed, true, 'landing in semi mode auto-dismisses consumed pill');

    // 2. Auto mode: PreToolUse NEVER blocks reversible git merge / push / deploy;
    // it surfaces a non-blocking dock pill once per high-risk diff and allows execution immediately.
    const cidAuto = 'conv_prelanding_auto_1111';
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'opus' });
    evaluateHookEvent(
      { hookEventName: 'PostToolUse', conversationId: cidAuto, cwd: REPO, toolCall: { name: 'edit_file', args: { Path: smallAbs } } },
      hookOpts()
    );
    evaluateHookEvent(
      { hookEventName: 'PostToolUse', conversationId: cidAuto, cwd: REPO, toolCall: { name: 'edit_file', args: { Path: riskAbs } } },
      hookOpts()
    );

    const allow1 = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff feat/css' } },
      },
      hookOpts({ gitSummary: riskSummary })
    );
    assert.deepEqual(allow1, { decision: 'allow' });
    const prop = readProposal(dirs, cidAuto);
    assert.equal(prop?.kind, 'risk');
    assert.match(prop?.reason || '', /Optional pre-merge high-risk review/);
    assert.equal(
      prop?.diffHash,
      computeAttributionHash({
        attributedRel: ['studio/styles/footer-capsules.css', 'studio/core/auth.mjs'],
        stopLines: 37,
        highRiskRel: ['studio/core/auth.mjs'],
      })
    );

    // Next-turn git merge & push remain strictly non-blocking
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidAuto,
          cwd: REPO,
          toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff feat/css' } },
        },
        hookOpts({ gitSummary: riskSummary })
      ),
      { decision: 'allow' }
    );

    // Dismissing pill with matching diffHash keeps push non-blocking and dismissed
    const cidDismiss = 'conv_predismiss_2222';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidDismiss,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: riskAbs } },
      },
      hookOpts()
    );
    const allowPush = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidDismiss,
        cwd: REPO,
        toolCall: { name: 'run_command', args: { CommandLine: 'git push origin feat/css' } },
      },
      hookOpts({ gitSummary: riskSummary })
    );
    assert.deepEqual(allowPush, { decision: 'allow' });
    const disProp = readProposal(dirs, cidDismiss);
    assert.ok(disProp?.diffHash);
    dismissOpusGateProposal(
      { cascadeId: cidDismiss, diffHash: disProp.diffHash },
      { proposalsDir: dirs.proposalsDir }
    );
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidDismiss,
          cwd: REPO,
          toolCall: { name: 'run_command', args: { CommandLine: 'git push origin feat/css' } },
        },
        hookOpts({ gitSummary: riskSummary })
      ),
      { decision: 'allow' }
    );
  } finally {
    dirs.cleanup();
  }
});

test('PreToolUse catches committed clean worktree diffs on git merge & handles cross-repo, overlap & brief fallback', async () => {
  const dirs = makeTempDirs('og-realgit-');
  const mainRepo = path.join(dirs.root, 'repo-main');
  const wtDir = path.join(dirs.root, 'repo-wt-feat');
  const otherRepo = path.join(dirs.root, 'repo-other');
  const cid = 'conv_realgit_3333';
  const cidOverlap = 'conv_overlap_7777';
  const hookOpts = makeHookOpts(dirs, 920_000);

  try {
    fs.mkdirSync(path.join(mainRepo, 'studio', 'core'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, 'studio', 'core', 'auth.mjs'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(mainRepo, 'notes.txt'), 'line 1\n');
    fs.mkdirSync(otherRepo, { recursive: true });
    fs.writeFileSync(path.join(otherRepo, 'notes.md'), '# Other repo\n');

    const gitIn = (dir, ...args) =>
      execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      });
    gitIn(mainRepo, 'init', '-b', 'main');
    gitIn(mainRepo, 'config', 'user.email', 'test@example.com');
    gitIn(mainRepo, 'config', 'user.name', 'Test User');
    gitIn(mainRepo, 'add', '.');
    gitIn(mainRepo, 'commit', '-m', 'init main');
    gitIn(mainRepo, 'worktree', 'add', '-b', 'feat/branch-diff', wtDir, 'main');

    gitIn(otherRepo, 'init', '-b', 'main');
    gitIn(otherRepo, 'config', 'user.email', 'test@example.com');
    gitIn(otherRepo, 'config', 'user.name', 'Test User');
    gitIn(otherRepo, 'add', '.');
    gitIn(otherRepo, 'commit', '-m', 'init other');

    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'opus' });
    writeQuota(dirs, { gemini: { fiveHourRemainingPct: 88, weeklyRemainingPct: 90 }, claude: { fiveHourRemainingPct: 75, weeklyRemainingPct: 80 } }, 920_000);

    const wtAuth = path.join(wtDir, 'studio', 'core', 'auth.mjs');
    const otherNotes = path.join(otherRepo, 'notes.md');
    fs.writeFileSync(wtAuth, 'export const v = 2;\nexport const paused = true;\n');
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: wtDir,
        toolCall: { name: 'edit_file', args: { Path: wtAuth } },
      },
      hookOpts()
    );
    gitIn(wtDir, 'add', '.');
    gitIn(wtDir, 'commit', '-m', 'feat: update kernel');

    // P1-1 regression: later touch in an unrelated repo must not bypass MAGA merge gate
    fs.writeFileSync(otherNotes, '# Other repo modified\n');
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: otherRepo,
        toolCall: { name: 'edit_file', args: { Path: otherNotes } },
      },
      hookOpts()
    );

    // Even with a clean working tree in wtDir + unrelated otherRepo touch, git merge in mainRepo detects committed diff
    // and surfaces a non-blocking dock pill without denying execution.
    const mergeRes = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd: mainRepo,
        toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff feat/branch-diff' } },
      },
      hookOpts()
    );
    assert.deepEqual(mergeRes, { decision: 'allow' });
    const prop = readProposal(dirs, cid);
    assert.equal(prop?.kind, 'risk');
    assert.deepEqual(prop?.highRiskFiles, ['studio/core/auth.mjs']);

    // P1-2(c): unrelated unstaged change filling diffStat does NOT skip committed high-risk branch diffSnippet fallback
    fs.writeFileSync(path.join(wtDir, 'notes.txt'), 'line 1 modified unstaged\n');
    const brief = await buildOpusHandoffBrief(
      { cascadeId: cid, dirPath: wtDir, model: 'opus' },
      {
        studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus' },
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        allowAnyDir: true,
        now: 920_000,
      }
    );
    assert.equal(brief.ok, true);
    assert.match(brief.swarmPrompt, /studio\/core\/auth\.mjs/);
    assert.match(brief.swarmPrompt, /\+export const paused = true;/);

    // P1-2(b): overlapping uncommitted edit on committed branch file uses merge-base unified diff (no double count & same hash after commit)
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'semi', opusGateModel: 'opus' }));
    fs.writeFileSync(path.join(wtDir, 'notes.txt'), 'line 1\n');
    fs.writeFileSync(wtAuth, 'export const v = 2;\nexport const paused = false;\n');
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidOverlap,
        cwd: wtDir,
        toolCall: { name: 'edit_file', args: { Path: wtAuth } },
      },
      hookOpts()
    );
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cidOverlap, cwd: wtDir, terminationReason: 'NO_TOOL_CALL' },
        hookOpts()
      ),
      {}
    );
    const overlapProp = readProposal(dirs, cidOverlap);
    assert.equal(overlapProp?.changedLines, 3, 'expected unified merge-base line count 3 (not double-counted 5)');
    gitIn(wtDir, 'add', 'studio/core/auth.mjs');
    gitIn(wtDir, 'commit', '-m', 'fix: toggle paused');
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidOverlap,
          cwd: mainRepo,
          toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff feat/branch-diff' } },
        },
        hookOpts()
      ),
      { decision: 'allow' }
    );
  } finally {
    dirs.cleanup();
  }
});

test('PostToolUse(swarm) requires review worker name and defers audit stamp until kill', () => {
  const dirs = makeTempDirs('og-swarm-sync-');
  const cid = 'conv_swarm_4444';
  const hookOpts = makeHookOpts(dirs, 930_000);

  try {
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'opus' });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 88, weeklyRemainingPct: 90 } }, 930_000);
    const riskAbs = path.join(REPO, 'studio/core/auth.mjs');
    const planAbs = path.join(REPO, 'docs/architecture-plan.md');

    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: riskAbs } },
      },
      hookOpts()
    );
    const riskSummary = {
      gitRoot: REPO,
      changedAbsFiles: [riskAbs],
      changedRelByAbs: { [riskAbs]: 'studio/core/auth.mjs' },
      perFileLines: { [riskAbs]: 35 },
      changedFiles: 1,
      changedLines: 35,
      gitHighRisk: ['studio/core/auth.mjs'],
      diffHash: 'swarm_diff_1',
    };

    const initialMerge = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd: REPO,
        toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff feat/x' } },
      },
      hookOpts({ gitSummary: riskSummary })
    );
    assert.deepEqual(initialMerge, { decision: 'allow' });
    assert.ok(readProposal(dirs, cid));

    // P1-3: Non-review coding worker using Opus must NOT dismiss or audit the gate
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: REPO,
        toolCall: {
          name: 'swarm',
          args: { action: 'add', name: 'coder-1', model: 'claude-opus-5-5-high' },
        },
      },
      hookOpts({ gitSummary: riskSummary })
    );
    assert.equal(fs.existsSync(proposalFile(dirs, cid)), true);

    // P1-3: Review worker add removes pending proposal pill while deferring audit baseline stamp until kill
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: REPO,
        toolCall: {
          name: 'swarm',
          args: { action: 'add', name: 'opus-p2', model: 'claude-opus-5-5-high' },
        },
      },
      hookOpts({ gitSummary: riskSummary })
    );
    assert.equal(fs.existsSync(proposalFile(dirs, cid)), false);

    // Review worker kill stamps audited baseline so Stop stays quiet for the reviewed diff
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: REPO,
        toolCall: {
          name: 'swarm',
          args: { action: 'kill', name: 'opus-p2' },
        },
      },
      hookOpts({ gitSummary: riskSummary })
    );

    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: cid, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
        hookOpts({ gitSummary: riskSummary })
      ),
      {}
    );
  } finally {
    dirs.cleanup();
  }
});

test('PreToolUse never blocks post-plan edits in semi mode, and enforces quota-guarded auto plan review in auto mode', () => {
  const dirs = makeTempDirs('og-plan-pause-');
  const cidSemi = 'conv_planpause_semi_5555';
  const cidAuto = 'conv_planpause_auto_5555';
  const hookOpts = makeHookOpts(dirs, 940_000);

  try {
    writePrefs(dirs, { opusGateMode: 'semi' });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 85 } }, 940_000);

    const planAbs = path.join(REPO, 'implementation_plan.md');
    const srcAbs = path.join(REPO, 'src/app.mjs');

    // 1. Semi mode: PostToolUse surfaces optional plan pill; editing source code proceeds without PreToolUse block
    evaluateHookEvent(
      { hookEventName: 'PostToolUse', conversationId: cidSemi, cwd: REPO, toolCall: { name: 'write_file', args: { Path: planAbs, Content: '# Multi-step plan' } } },
      hookOpts()
    );
    assert.equal(readProposal(dirs, cidSemi)?.kind, 'plan');
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'PreToolUse', conversationId: cidSemi, cwd: REPO, toolCall: { name: 'edit_file', args: { Path: srcAbs } } },
        hookOpts()
      ),
      { decision: 'allow' }
    );
    assert.equal(readProposal(dirs, cidSemi)?.dismissed, true, 'starting coding dismisses optional plan pill in semi mode');

    // 2. Auto mode: PreToolUse NEVER blocks post-plan source edits — publishes optional dock pill and allows seamlessly
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto' }));
    evaluateHookEvent(
      { hookEventName: 'PostToolUse', conversationId: cidAuto, cwd: REPO, toolCall: { name: 'write_file', args: { Path: planAbs, Content: '# Multi-step plan' } } },
      hookOpts()
    );
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'PreToolUse', conversationId: cidAuto, cwd: REPO, toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'design-plan.md') } } },
        hookOpts()
      ),
      { decision: 'allow' }
    );
    const allowCode = evaluateHookEvent(
      { hookEventName: 'PreToolUse', conversationId: cidAuto, cwd: REPO, toolCall: { name: 'edit_file', args: { Path: srcAbs } } },
      hookOpts()
    );
    assert.deepEqual(allowCode, { decision: 'allow' });
    assert.equal(readProposal(dirs, cidAuto)?.kind, 'plan');
  } finally {
    dirs.cleanup();
  }
});

test('opus-gate-pill localizes pre-landing and pre-plan proposal reasons in zh-CN', { skip: skipDom }, async () => {
  const cid = 'conv_reason_zh_6666';
  const dom = makePillDom(cid);

  await withMockDom(dom, async () => {
    let curProposal = {
      kind: 'risk',
      reason: 'Pre-merge high-risk changes (auth.mjs)',
      diffHash: 'zh_hash_1',
      reviewerModel: 'opus',
      quotaPool: 'claude',
      recommendedTier: 'high',
      quotaBlocked: false,
      ts: Date.now(),
    };
    window.__agProjectCall = async (action) => {
      if (action === 'opus.status.get' || action === 'getOpusGateStatus') {
        return {
          ok: true,
          pluginInstalled: true,
          quotaState: { claude: { fiveHourRemainingPct: 88, weeklyRemainingPct: 90 } },
          proposal: curProposal,
        };
      }
      return { ok: true };
    };
    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { opusGateMode: 'semi', opusGateModel: 'opus' } });
    let autonomy = null;
    const runtime = createOpusGatePillRuntime({
      studioPrefs,
      onStateChange: () => autonomy?.sync?.(),
    });
    autonomy = createAutonomyPillRuntime({ studioPrefs, reviewController: runtime });
    try {
      runtime.sync();
      await tick(30);
      document.querySelector('#agy-autonomy-pill .agy-auto-main')?.click();
      assert.match(document.querySelector('#agy-autonomy-menu .agy-am-card.is-review .agy-am-card-desc')?.textContent || '', /合并前涉及高风险文件：auth\.mjs/);
      document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

      curProposal = {
        ...curProposal,
        kind: 'stop',
        reason: 'Pre-merge review (4 files, 180 lines)',
        diffHash: 'zh_hash_2',
      };
      window.history.pushState({}, '', '/c/conv_reason_zh_6667');
      runtime.sync();
      await tick(30);
      document.querySelector('#agy-autonomy-pill .agy-auto-main')?.click();
      assert.match(document.querySelector('#agy-autonomy-menu .agy-am-card.is-review .agy-am-card-desc')?.textContent || '', /合并前待审 · 4 个文件，约 180 行/);
      document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

      curProposal = {
        ...curProposal,
        kind: 'plan',
        reason: 'Plan artifact pending review before coding (implementation_plan.md)',
        diffHash: 'zh_hash_3',
      };
      window.history.pushState({}, '', '/c/conv_reason_zh_6668');
      runtime.sync();
      await tick(30);
      document.querySelector('#agy-autonomy-pill .agy-auto-main')?.click();
      assert.match(document.querySelector('#agy-autonomy-menu .agy-am-card.is-review .agy-am-card-desc')?.textContent || '', /方案文档待确认：implementation_plan\.md/);
    } finally {
      autonomy.dispose();
      runtime.dispose();
      studioPrefs.dispose();
    }
  });
});

test('A2: PreToolUse(swarm) enforces Opus/Carbon model family even during active plan-gate without false positives, and PostToolUse warns on read-back mismatch', () => {
  const gateHooksCfg = JSON.parse(
    fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks.json'), 'utf8')
  );
  assert.match(gateHooksCfg['maga-opus-gate'].PreToolUse[0].matcher, /\bswarm\b/);
  const gateSrcLines = fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs'), 'utf8').split('\n').length;
  assert.ok(gateSrcLines <= 250, `gate-check.mjs must stay <= 250 lines (got ${gateSrcLines})`);

  const dirs = makeTempDirs('og-swarm-model-');
  const hookOpts = makeHookOpts(dirs, 995_000);

  try {
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'opus' });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 } }, 995_000);

    // 1. Denied when name/brief declares Opus or Carbon without matching model
    const denyMissing = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_swarm_guard_1',
        toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus', brief: 'Review plan' } },
      },
      hookOpts()
    );
    assert.equal(denyMissing.decision, 'deny');
    assert.match(denyMissing.reason, /claude-opus-5-5-high/);

    const denyWrongFamily = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_swarm_guard_1',
        toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus', model: 'gemini-4-hydrogen-xhigh', brief: 'Review' } },
      },
      hookOpts()
    );
    assert.equal(denyWrongFamily.decision, 'deny');

    const denyCarbon = evaluateSwarmModelDecl({ action: 'add', name: 'review-carbon', model: 'claude-opus-5-5-high' });
    assert.equal(denyCarbon.decision, 'deny');
    assert.match(denyCarbon.reason, /gemini-4-carbon-high/);

    const denyModelAction = evaluateSwarmModelDecl({ action: 'model', name: 'opus-arch', model: '' });
    assert.equal(denyModelAction.decision, 'deny');

    const denyZhBrief = evaluateSwarmModelDecl({
      action: 'add',
      name: 'architect-1',
      brief: '你是 **Claude Opus** 架构审阅员，负责评审架构设计。',
    });
    assert.equal(denyZhBrief.decision, 'deny');

    const denyEnBriefCarbon = evaluateSwarmModelDecl({
      action: 'add',
      name: 'reviewer-2',
      brief: 'You are Gemini 4 Carbon deep reviewer.',
    });
    assert.equal(denyEnBriefCarbon.decision, 'deny');

    // 2. Display names & exact IDs allowed; ordinary brief mentioning maga-opus-gate allowed (zero false positives)
    assert.deepEqual(
      evaluateSwarmModelDecl({ action: 'add', name: 'review-opus', model: 'Claude Opus 5.5 (High)' }),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateSwarmModelDecl({ action: 'add', name: 'review-carbon', model: 'gemini-4-carbon-high' }),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateSwarmModelDecl({
        action: 'add',
        name: 'worker-1',
        brief: 'Inspect studio/plugin/maga-opus-gate/hooks/gate-check.mjs and fix test assertions.',
      }),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateSwarmModelDecl({
        action: 'add',
        name: 'opus-gate-tests',
        brief: 'Run probe quota for claude-opus-5-5-high and carbon gate checks.',
      }),
      { decision: 'allow' },
      'hyphenated plugin/test worker names (-gate) and prose mentions do not false-trigger'
    );
    assert.equal(
      evaluateSwarmModelDecl({
        action: 'add',
        name: 'review-opus-pr1',
        brief: 'Audit PR 1',
      }).decision,
      'deny'
    );
    assert.deepEqual(
      evaluateSwarmModelDecl({
        action: 'model',
        name: 'review-opus',
        model: 'gemini-4-hydrogen-tiered-high',
      }),
      { decision: 'allow' },
      'quota fallback switching an opus worker via action=model to explicit Gemini model is allowed'
    );
    assert.deepEqual(
      evaluateSwarmModelDecl({
        action: 'add',
        name: 'review-1',
        brief: 'Role: Bold MLLM co-architect (`claude-opus-5-5-high`).',
      }).decision,
      'deny',
      'explicit claude-opus-* model ID in brief header without model arg is denied'
    );
    assert.deepEqual(
      evaluateSwarmModelDecl({
        action: 'add',
        name: 'final-gate',
        brief: 'Final architecture gate (claude-opus-5-5-high): audit PR.',
        model: 'claude-opus-5-5-high',
      }),
      { decision: 'allow' },
      'parenthesized claude-opus-* model ID in brief with matching model passes (group-2 capture)'
    );
    assert.match(
      evaluateSwarmModelDecl({
        action: 'add',
        name: 'final-gate',
        brief: 'Final architecture gate (claude-opus-5-5-high): audit PR.',
        model: 'gemini-4-carbon-high',
      }).reason || '',
      /claude-opus-5-5-high/,
      'parenthesized claude-opus-* mismatch demands claude-opus-5-5-high, not carbon'
    );
    assert.deepEqual(
      evaluateSwarmModelDecl({ action: 'status', name: 'review-opus' }),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_swarm_child_skip',
          isSubagent: true,
          toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } },
        },
        hookOpts()
      ),
      { decision: 'allow' },
      'subagent payload bypasses coordinator swarm check symmetrically'
    );

    // 3. Active plan-gate does NOT self-lock PreToolUse(swarm)
    const cidPlan = 'conv_swarm_plan_active';
    const complexPlan = '# Swarm Guard Plan\n1. Update gate-check.mjs\n2. Update hooks.json\n3. Update tests\n4. Run verify';
    const planDeny = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidPlan,
        cwd: REPO,
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } },
      },
      hookOpts()
    );
    assert.equal(planDeny.decision, 'deny');
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidPlan,
          cwd: REPO,
          toolCall: {
            name: 'swarm',
            args: { action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high', brief: 'Review saved plan' },
          },
        },
        hookOpts()
      ),
      { decision: 'allow' }
    );

    // 4. PostToolUse(swarm) read-back verification warns on model family mismatch & clears cleanly when matched
    const postMismatch = evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidPlan,
        cwd: REPO,
        toolCall: {
          name: 'swarm',
          args: { action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high' },
        },
        toolResult: {
          output: JSON.stringify({
            status: 'added',
            name: 'review-opus',
            model: 'gemini-4-hydrogen-tiered-xhigh',
          }),
        },
      },
      hookOpts()
    );
    assert.equal(postMismatch.systemMessage, '');
    assert.match(postMismatch.metadata?.user_markdown || '', /gemini-4-hydrogen-tiered-xhigh/);

    const postMatch = evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv_swarm_match_2',
        cwd: REPO,
        toolCall: {
          name: 'swarm',
          args: { action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high' },
        },
        toolResult: {
          output: JSON.stringify({
            status: 'added',
            name: 'review-opus',
            model: 'claude-opus-5-5-high',
          }),
        },
      },
      hookOpts()
    );
    assert.deepEqual(postMatch, {});

    // 5. PostToolUse(swarm) mismatch warning stays symmetric when opusGateMode='off' & fleetEnabled=false
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'off' }));
    const offModeMismatch = evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv_swarm_off_sym',
        cwd: REPO,
        toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high' } },
        toolResult: { output: JSON.stringify({ status: 'added', name: 'review-opus', model: 'gemini-4-hydrogen-tiered-high' }) },
      },
      hookOpts({ fleetEnabled: false })
    );
    assert.equal(offModeMismatch.systemMessage, '');
    assert.match(offModeMismatch.metadata?.user_markdown || '', /gemini-4-hydrogen-tiered-high/);

    // 6. Unpinned generic worker safety net on Carbon/Opus/Fleet sessions prevents silent inheritance
    assert.deepEqual(
      evaluateSwarmModelDecl({ action: 'add', name: 'worker-1', brief: 'Edit files' }, { fleetActive: true }),
      { decision: 'allow', overwrite: { model: 'gemini-4-neon-high' } }
    );
    for (const verifierName of ['verifier', 'verifier-1', 'audit', 'auditor-2', 'checker_1']) {
      assert.deepEqual(
        evaluateSwarmModelDecl(
          { action: 'add', name: verifierName, brief: 'Verify diff' },
          { parentModelName: 'Gemini 4 Carbon (High)' }
        ),
        { decision: 'allow', overwrite: { model: 'gemini-4-carbon-high' } },
        `${verifierName} defaults to gemini-4-carbon-high`
      );
    }
    assert.deepEqual(
      evaluateSwarmModelDecl(
        { action: 'add', name: 'worker-1', model: 'gemini-4-hydrogen-high', brief: 'Edit files' },
        { parentModelName: 'Claude Opus 5.5 (High)', fleetActive: true }
      ),
      { decision: 'allow' },
      'explicit model on generic worker stays untouched'
    );
    assert.equal(
      evaluateSwarmModelDecl(
        { action: 'add', name: 'review-opus', brief: 'Review plan' },
        { parentModelName: 'Gemini 4 Carbon (High)', fleetActive: true }
      ).decision,
      'deny',
      'review-opus without model is still denied first even when fleetActive/Carbon'
    );
    assert.equal(
      evaluateSwarmModelDecl(
        { action: 'add', name: 'review-carbon', brief: 'Review diff' },
        { parentModelName: 'Claude Opus 5.5 (High)', fleetActive: true }
      ).decision,
      'deny',
      'review-carbon without model is still denied first even when fleetActive/Opus'
    );
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_swarm_unpinned_carbon',
          modelName: 'Gemini 4 Carbon (High)',
          toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-1', brief: 'Implement' } },
        },
        hookOpts({ fleetEnabled: false })
      ),
      { decision: 'allow', overwrite: { model: 'gemini-4-neon-high' } }
    );
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_swarm_unpinned_opus',
          modelName: 'Claude Opus 5.5 (High)',
          toolCall: { name: 'swarm', args: { action: 'add', name: 'verifier-1', brief: 'Verify tests' } },
        },
        hookOpts({ fleetEnabled: false })
      ),
      { decision: 'allow', overwrite: { model: 'gemini-4-carbon-high' } }
    );
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_swarm_pinned_fleet',
          modelName: 'Gemini 4 Carbon (High)',
          toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-1', model: 'gemini-4-neon-high', brief: 'Implement' } },
        },
        hookOpts({ fleetEnabled: true })
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_swarm_non_carbon_no_fleet',
          modelName: 'Gemini 4 Neon (High)',
          toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-1', brief: 'Implement' } },
        },
        hookOpts({ fleetEnabled: false })
      ),
      { decision: 'allow' }
    );
  } finally {
    dirs.cleanup();
  }
});

test('PreToolUse never blocks landing in auto mode and surfaces optional high-risk proposal cleanly without burning autoCalls', () => {
  const dirs = makeTempDirs('og-autocap-');
  const cid = 'conv_autocap_8888';
  const hookOpts = makeHookOpts(dirs, 950_000);

  try {
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'opus', opusGateMaxAutoPerSession: 2 });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 85, weeklyRemainingPct: 90 } }, 950_000);

    const kAbs = path.join(REPO, 'studio/core/auth.mjs');
    const dAbs = path.join(REPO, 'studio/core/security.mjs');

    const touchAndMakeSummary = (absFiles, rels) => {
      evaluateHookEvent(
        { hookEventName: 'PostToolUse', conversationId: cid, cwd: REPO, toolCall: { name: 'edit_file', args: { Path: absFiles[absFiles.length - 1] } } },
        hookOpts()
      );
      const changedRelByAbs = {};
      const perFileLines = {};
      absFiles.forEach((a, i) => {
        changedRelByAbs[a] = rels[i];
        perFileLines[a] = 20 + i * 5;
      });
      return {
        gitRoot: REPO,
        changedAbsFiles: absFiles,
        changedRelByAbs,
        perFileLines,
        changedFiles: absFiles.length,
        changedLines: Object.values(perFileLines).reduce((s, n) => s + n, 0),
        gitHighRisk: rels,
        diffHash: `diff_${absFiles.length}`,
      };
    };

    const s1 = touchAndMakeSummary([kAbs], ['studio/core/auth.mjs']);
    const r1 = evaluateHookEvent(
      { hookEventName: 'PreToolUse', conversationId: cid, cwd: REPO, toolCall: { name: 'run_command', args: { CommandLine: 'git merge feat/1' } } },
      hookOpts({ gitSummary: s1 })
    );
    assert.deepEqual(r1, { decision: 'allow' });
    assert.equal(readProposal(dirs, cid)?.kind, 'risk');

    const s2 = touchAndMakeSummary([kAbs, dAbs], ['studio/core/auth.mjs', 'studio/core/security.mjs']);
    const r2 = evaluateHookEvent(
      { hookEventName: 'PreToolUse', conversationId: cid, cwd: REPO, toolCall: { name: 'run_command', args: { CommandLine: 'git merge feat/1' } } },
      hookOpts({ gitSummary: s2 })
    );
    assert.deepEqual(r2, { decision: 'allow' });
    assert.equal(readProposal(dirs, cid)?.kind, 'risk');
  } finally {
    dirs.cleanup();
  }
});

test('opus-gate-pill morphs to live reviewing state with Effort canvas & panel jump', { skip: skipDom }, async () => {
  const cid = 'conv_live_rev_9999';
  const dom = makePillDom(cid);

  await withMockDom(dom, async () => {
    const openedSubagents = [];
    let openId = '';
    let codexPaints = 0;
    let claudePaints = 0;
    let lastClaudeOpts = null;
    const mockThemes = {
      CLAUDE_PALETTES: { opus: { id: 'opus', speedMul: 0.94 } },
      paintCodexSlider: () => {
        codexPaints += 1;
      },
      paintClaudeSlider: (_ctx, _pal, _theme, _w, _h, _flow, _clock, _energy, opts) => {
        claudePaints += 1;
        lastClaudeOpts = opts;
      },
    };
    dom.window.HTMLCanvasElement.prototype.getContext = () => ({ setTransform() {} });
    window.__agProjectCall = async () => ({
      ok: true,
      pluginInstalled: true,
      quotaState: { claude: { fiveHourRemainingPct: 88, weeklyRemainingPct: 90 } },
      proposal: null,
    });
    window.__ag_last_metrics = {
      cascadeId: cid,
      stats: {
        children: [{ id: 'sub-opus-1', agentName: 'review-opus', running: true, killed: false, calls: 3, outTok: 1500 }],
      },
    };

    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { opusGateMode: 'semi', opusGateModel: 'opus', motionLevel: 'off' } });
    let autonomy = null;
    const runtime = createOpusGatePillRuntime({
      studioPrefs,
      openSubagent: (id, label) => openedSubagents.push([id, label]),
      isSubagentOpen: (id) => Boolean(openId && id === openId),
      onStateChange: () => autonomy?.sync?.(),
    });
    autonomy = createAutonomyPillRuntime({
      studioPrefs,
      motionThemes: () => mockThemes,
      reviewController: runtime,
    });
    const savedRafDesc = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const savedCafDesc = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
    try {
      assert.ok(runtime.topics.includes('metrics'));
      assert.ok(runtime.topics.includes('subagent'));

      runtime.sync();
      const pill = document.getElementById('agy-autonomy-pill');
      assert.ok(pill, 'expected live reviewing unified pill even with no proposal');
      assert.equal(pill.getAttribute('data-reviewing'), '1');
      assert.equal(pill.getAttribute('data-reviewer-model'), 'opus');
      assert.equal(pill.getAttribute('data-linked-open'), '0');
      assert.equal(pill.querySelector('.agy-auto-label')?.textContent, 'Opus 审查中');
      const goBtn = pill.querySelector('.agy-auto-main');
      assert.match(goBtn?.title || '', /3 次调用/);
      assert.match(goBtn?.title || '', /1\.5k tok/);
      assert.match(goBtn?.title || '', /点击查看审查子代理进度/);
      assert.ok(pill.querySelector('.agy-auto-fx'));
      assert.equal(claudePaints >= 1, true);
      assert.equal(lastClaudeOpts?.isLight, true);

      // Dark theme toggles isLight to false on canvas paint
      document.documentElement.setAttribute('data-ag-theme-mode', 'dark');
      autonomy.sync();
      assert.equal(lastClaudeOpts?.isLight, false);

      // Typing in editor does NOT hide active reviewing pill
      const editor = document.querySelector('[data-lexical-editor="true"]');
      editor.textContent = 'follow-up draft while reviewing';
      runtime.sync();
      assert.equal(pill.getAttribute('data-reviewing'), '1', 'reviewing pill stays visible while typing');

      // Linked side panel open state reflects in data-linked-open & tooltip
      openId = 'sub-opus-1';
      runtime.sync();
      assert.equal(pill.getAttribute('data-linked-open'), '1');
      assert.match(goBtn?.title || '', /点击收起审查侧栏/);
      openId = '';
      editor.textContent = '';

      pill.querySelector('.agy-auto-main')?.click();
      assert.deepEqual(openedSubagents, [['sub-opus-1', 'review-opus']]);
      assert.equal(document.getElementById('agy-autonomy-menu'), null);

      // Switch active reviewer to Codex
      window.__ag_last_metrics.stats.children = [
        { id: 'sub-codex-1', agentName: 'codex_review', running: true, killed: false },
      ];
      runtime.sync();
      assert.equal(pill.getAttribute('data-reviewer-model'), 'codex');
      assert.equal(pill.querySelector('.agy-auto-label')?.textContent, 'Codex 审查中');
      assert.equal(codexPaints >= 1, true);

      // Multi-word title fallback without agentName
      window.__ag_last_metrics.stats.children = [
        { id: 'sub-title-1', title: 'Opus Review Check', running: true, killed: false },
      ];
      runtime.sync();
      assert.equal(pill.getAttribute('data-reviewer-model'), 'opus');
      assert.equal(pill.querySelector('.agy-auto-label')?.textContent, 'Opus 审查中');

      // Visibility-aware rAF pauses when document.hidden=true and resumes on visibilitychange
      let hiddenVal = false;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hiddenVal });
      let nextRafId = 1;
      const rafCallbacks = new Map();
      globalThis.requestAnimationFrame = (cb) => {
        const id = nextRafId++;
        rafCallbacks.set(id, cb);
        return id;
      };
      globalThis.cancelAnimationFrame = (id) => {
        rafCallbacks.delete(id);
      };
      studioPrefs.patch({ motionLevel: 'full' });
      autonomy.sync();
      assert.equal(rafCallbacks.size, 1, 'animated reviewing pill schedules rAF when visible');

      hiddenVal = true;
      const pausedTick = Array.from(rafCallbacks.values())[0];
      rafCallbacks.clear();
      pausedTick(100);
      assert.equal(rafCallbacks.size, 0, 'rAF loop pauses without rescheduling when document.hidden is true');

      const paintsBeforeResume = claudePaints;
      hiddenVal = false;
      document.dispatchEvent(new dom.window.Event('visibilitychange'));
      assert.equal(rafCallbacks.size, 1, 'visibilitychange resumes rAF loop when visible again');
      const resumedTick = Array.from(rafCallbacks.values())[0];
      rafCallbacks.clear();
      resumedTick(132);
      assert.equal(claudePaints > paintsBeforeResume, true);

      // Stopping reviewer transitions unified pill cleanly back to calm idle state
      window.__ag_last_metrics.stats.children = [
        { id: 'sub-title-1', title: 'Opus Review Check', running: false, killed: false },
      ];
      runtime.sync();
      assert.equal(pill.getAttribute('data-reviewing'), '0');
      assert.equal(pill.getAttribute('data-state'), 'idle');
    } finally {
      if (savedRafDesc) Object.defineProperty(globalThis, 'requestAnimationFrame', savedRafDesc);
      else delete globalThis.requestAnimationFrame;
      if (savedCafDesc) Object.defineProperty(globalThis, 'cancelAnimationFrame', savedCafDesc);
      else delete globalThis.cancelAnimationFrame;
      autonomy.dispose();
      runtime.dispose();
      studioPrefs.dispose();
    }
  });
});

test('Auto-dismisses consumed hook proposals across PreToolUse, PostToolUse and clean Stop turns', () => {
  const dirs = makeTempDirs('og-autodismiss-');
  const hookOpts = makeHookOpts(dirs, 950_000);

  try {
    writePrefs(dirs, { opusGateMode: 'semi' });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 85 } }, 950_000);

    // 1. Semi-mode Stop surfaces proposal -> next-turn git merge allows directly & auto-dismisses proposal
    const cidMerge = 'conv_autodismiss_merge_1';
    const riskSummary = {
      gitRoot: REPO,
      changedAbsFiles: [path.join(REPO, 'studio/core/auth.mjs')],
      changedFiles: 1,
      changedLines: 25,
      gitHighRisk: ['studio/core/auth.mjs'],
      diffHash: 'hash_merge_auto_1',
    };
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidMerge,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'studio/core/auth.mjs') } },
      },
      hookOpts()
    );
    evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidMerge, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: riskSummary })
    );
    assert.equal(readProposal(dirs, cidMerge)?.dismissed, false, 'proposal stays visible while waiting on user');

    const allowMerge = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidMerge,
        cwd: REPO,
        toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff feat/x' } },
      },
      hookOpts({ gitSummary: riskSummary })
    );
    assert.deepEqual(allowMerge, { decision: 'allow' });
    assert.equal(readProposal(dirs, cidMerge)?.dismissed, true, 'next-turn landing allow must dismiss proposal');

    // 2. Plan pause -> Stop -> next-turn non-plan edit_file allows & dismisses plan proposal
    const cidPlan = 'conv_autodismiss_plan_2';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidPlan,
        cwd: REPO,
        toolCall: { name: 'write_file', args: { Path: path.join(REPO, 'implementation_plan.md'), Content: '# Plan X' } },
      },
      hookOpts()
    );
    assert.equal(readProposal(dirs, cidPlan)?.kind, 'plan');
    assert.equal(readProposal(dirs, cidPlan)?.dismissed, false);

    const emptyGit = { gitRoot: REPO, changedAbsFiles: [], changedFiles: 0, changedLines: 0, gitHighRisk: [], diffHash: 'empty' };
    evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidPlan, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: emptyGit })
    );
    assert.equal(readProposal(dirs, cidPlan)?.dismissed, false, 'same-turn plan Stop preserves proposal');

    const allowEdit = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidPlan,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'src/app.mjs') } },
      },
      hookOpts()
    );
    assert.deepEqual(allowEdit, { decision: 'allow' });
    assert.equal(readProposal(dirs, cidPlan)?.dismissed, true, 'proceeding with source edit must dismiss plan proposal');

    // 3. PostToolUse successful run_command clears stale Rung 2 debug proposal
    const cidDebug = 'conv_autodismiss_debug_3';
    for (let i = 1; i <= 5; i += 1) {
      evaluateHookEvent(
        { hookEventName: 'PostToolUse', conversationId: cidDebug, toolCall: { name: 'run_command' }, error: `err ${i}` },
        hookOpts()
      );
    }
    assert.equal(readProposal(dirs, cidDebug)?.kind, 'debug');
    assert.equal(readProposal(dirs, cidDebug)?.dismissed, false);

    evaluateHookEvent(
      { hookEventName: 'PostToolUse', conversationId: cidDebug, toolCall: { name: 'run_command' }, error: '' },
      hookOpts()
    );
    assert.equal(readProposal(dirs, cidDebug)?.dismissed, true, 'successful command clears debug proposal');

    // 4. Subsequent clean Stop dismisses stale hook risk proposal while preserving semantic proposals
    const cidStop = 'conv_autodismiss_stop_4';
    writeOpusGateProposal(
      cidStop,
      { kind: 'risk', source: 'hook', diffHash: 'h-stale', ts: 950_000, dismissed: false },
      { proposalsDir: dirs.proposalsDir }
    );
    evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidStop, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: emptyGit })
    );
    assert.equal(readProposal(dirs, cidStop)?.dismissed, true, 'clean Stop dismisses prior-turn hook risk proposal');

    writeOpusGateProposal(
      cidStop,
      { kind: 'risk', source: 'semantic', diffHash: 'h-sem', ts: 950_000, dismissed: false },
      { proposalsDir: dirs.proposalsDir }
    );
    evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidStop, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: emptyGit })
    );
    assert.equal(readProposal(dirs, cidStop)?.dismissed, false, 'clean Stop preserves semantic preflight proposal');
  } finally {
    dirs.cleanup();
  }
});

test('isComplexPlanText separates trivial follow-ups from complex multi-file or structured plans', () => {
  assert.equal(isComplexPlanText(''), false);
  assert.equal(isComplexPlanText('   \n  '), false);
  assert.equal(isComplexPlanText('Fix the typo in README.md and run npm test.'), false);
  assert.equal(
    isComplexPlanText('# Follow-up\n1. Edit src/a.mjs\n2. Edit src/b.mjs\n3. Run test\n4. Done', 1),
    false,
    'non-first short follow-up under 600 chars should pass through'
  );
  assert.equal(
    isComplexPlanText('Touch studio/a.mjs, studio/b.mjs, and test/c.test.mjs for the fix.'),
    true,
    '3+ distinct file paths trigger review gate'
  );
  assert.equal(
    isComplexPlanText('# Architecture Plan\n1. Update gate hook\n2. Add snapshot file\n3. Wire mode check\n4. Verify tests'),
    true,
    'heading + 4+ steps trigger review gate'
  );
  assert.equal(isComplexPlanText('x'.repeat(1205)), true, '>1200 chars trigger review gate');
});

test('PreToolUse(exit_plan_mode) gates complex plans once per episode in auto mode, saves plan snapshot, and surfaces non-blocking pills in semi/downgrade', () => {
  const dirs = makeTempDirs('og-exit-plan-');
  const hookOpts = makeHookOpts(dirs, 980_000);
  const complexPlan1 =
    '# Plan v1\n1. Update studio/plugin/maga-opus-gate/hooks.json\n2. Update studio/plugin/maga-opus-gate/hooks/gate-check.mjs\n3. Update studio/modules/settings/views.mjs\n4. Run npm test';
  const complexPlan1Revised =
    '# Plan v1 Revised\n1. Update studio/plugin/maga-opus-gate/hooks.json\n2. Update studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs\n3. Update studio/modules/settings/views.mjs\n4. Run npm test';
  const shortFollowUp =
    '# Minor tweak\n1. Touch studio/a.mjs\n2. Touch studio/b.mjs\n3. Touch test/c.test.mjs\n4. Run test';
  const complexPlan2 =
    '# Plan v2\n1. Refactor studio/daemon/git-workflow-service.mjs\n2. Update studio/plugin/maga-git-workflow/lib/repo-profile.mjs\n3. Update test/adaptive-governance.test.mjs\n4. Verify suites\n\nDetails: ' +
    'Ensure project-level governance entries created by auto-evolution use inherit unless explicitly pinned by the user, and keep full backward compatibility with observe/research-cluster repos while aligning Settings copy. '.repeat(3);
  const complexPlan3 =
    '# Plan v3\n1. Tune core/daemon.mjs\n2. Update core/runtime.js\n3. Update user/custom.css\n4. Run tests\n\nDetails: ' +
    'Audit rendering invalidation, synchronize host configuration safely across daemon restarts, and verify Windows and macOS layout geometry regression tests remain green across all suites. '.repeat(3);

  try {
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 85, weeklyRemainingPct: 80 } }, 980_000);
    writePrefs(dirs, { opusGateMode: 'auto', opusGateMaxAutoPerSession: 2 });

    // 1. Trivial plan passes without saving plan snapshot or burning autoCalls
    const cidAuto = 'conv_exit_auto_1';
    const trivialRes = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: { name: 'exit_plan_mode', args: { plan: 'Run npm test and report.' } },
      },
      hookOpts()
    );
    assert.deepEqual(trivialRes, { decision: 'allow' });
    assert.equal(
      fs.readdirSync(dirs.pluginDataDir).filter((f) => f.endsWith('.md')).length,
      0,
      'trivial plan must not write snapshot'
    );

    // 2. Complex plan in auto mode is denied ONCE and saved to disk
    const deny1 = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan1 } },
      },
      hookOpts()
    );
    assert.equal(deny1.decision, 'deny');
    assert.match(deny1.reason, /\[MAGA Review Gate · plan\]/);
    const mdFiles = fs.readdirSync(dirs.pluginDataDir).filter((f) => f.startsWith(`${cidAuto}.plan-`) && f.endsWith('.md'));
    assert.equal(mdFiles.length, 1);
    const savedPlanPath = path.join(dirs.pluginDataDir, mdFiles[0]);
    assert.equal(fs.readFileSync(savedPlanPath, 'utf8'), complexPlan1);
    assert.ok(deny1.reason.includes(savedPlanPath.replace(/\\/g, '/')));
    assert.equal(
      sanitizePathDisplay('D:\\a\\_temp\\测试 用户 (x64)\\plan.md'),
      'D:/a/_temp/测试 用户 (x64)/plan.md'
    );
    assert.equal(sanitizePathDisplay('path/with`cmd`\n$VAR;rm'), 'path/withcmd_VAR_rm');
    const stateAfterDeny1 = JSON.parse(fs.readFileSync(path.join(dirs.pluginDataDir, `${cidAuto}.json`), 'utf8'));
    assert.equal(stateAfterDeny1.autoCalls, 1);

    const assertAllowWithLicense = (res, msg) => {
      assert.equal(res?.decision, 'allow', msg);
      assert.match(res?.overwrite?.plan || '', /Execution license:/, msg);
    };

    // 3. Re-calling exit_plan_mode in same episode with a DIFFERENT revised plan hash is allowed with Execution license
    const allowRevised = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan1Revised } },
      },
      hookOpts()
    );
    assertAllowWithLicense(allowRevised, 'revised complex plan receives execution license overwrite');

    // Subsequent Stop must NOT re-trigger a stale plan gate
    const stopAfterPlan = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidAuto, cwd: REPO, terminationReason: 'NO_TOOL_CALL' },
      hookOpts({ gitSummary: { gitRoot: REPO, changedAbsFiles: [], changedFiles: 0, changedLines: 0, gitHighRisk: [], diffHash: 'empty' } })
    );
    assert.deepEqual(stopAfterPlan, {});

    // 4. Non-plan code edit advances execEpoch; short <600-char follow-up passes, while a substantial >=600-char plan in next episode is denied once
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'src', 'app.mjs') } },
      },
      hookOpts()
    );
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidAuto,
          cwd: REPO,
          toolCall: { name: 'exit_plan_mode', args: { plan: shortFollowUp } },
        },
        hookOpts()
      ),
      { decision: 'allow' },
      'short <600-char follow-up after an initial complex plan must pass silently'
    );
    const deny2 = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan2 } },
      },
      hookOpts()
    );
    assert.equal(deny2.decision, 'deny');
    assertAllowWithLicense(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidAuto,
          cwd: REPO,
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan2 } },
        },
        hookOpts()
      ),
      'complexPlan2 re-call receives execution license overwrite'
    );

    // 5. Next episode hitting autoCalls cap allows & writes non-blocking plan proposal
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: { name: 'edit_file', args: { Path: path.join(REPO, 'src', 'app2.mjs') } },
      },
      hookOpts()
    );
    const allowCapped = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidAuto,
        cwd: REPO,
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan3 } },
      },
      hookOpts()
    );
    assertAllowWithLicense(allowCapped, 'capped complexPlan3 receives execution license overwrite');
    const cappedProp = readProposal(dirs, cidAuto);
    assert.equal(cappedProp?.kind, 'plan');
    assert.equal(cappedProp?.dismissed, false);

    // 6. Prior swarm review in current episode marks episode reviewed so exit_plan_mode passes immediately
    const cidSwarm = 'conv_exit_swarm_2';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidSwarm,
        cwd: REPO,
        toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } },
      },
      hookOpts()
    );
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidSwarm,
        cwd: REPO,
        toolCall: { name: 'swarm', args: { action: 'kill', name: 'review-opus' } },
      },
      hookOpts()
    );
    assertAllowWithLicense(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidSwarm,
          cwd: REPO,
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan1 } },
        },
        hookOpts()
      ),
      'swarm-reviewed complexPlan1 receives execution license overwrite'
    );

    // 7. Quota blocked in auto mode -> allows & writes non-blocking proposal; self -> allows with license & skips proposal; subagent -> silent allow
    const cidQuota = 'conv_exit_quota_3';
    fs.writeFileSync(
      dirs.quotaStateFile,
      JSON.stringify({ schema: 1, updatedAt: 980_000, claude: { fiveHourRemainingPct: 10, weeklyRemainingPct: 70 } })
    );
    assertAllowWithLicense(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidQuota,
          cwd: REPO,
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan1 } },
        },
        hookOpts()
      ),
      'quota-blocked complexPlan1 receives execution license overwrite'
    );
    assert.equal(readProposal(dirs, cidQuota)?.kind, 'plan');
    assert.equal(readProposal(dirs, cidQuota)?.quotaBlocked, true);

    const cidSelf = 'conv_exit_self_4';
    assertAllowWithLicense(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidSelf,
          cwd: REPO,
          modelName: 'Claude Opus 5.5 (High)',
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan1 } },
        },
        hookOpts()
      ),
      'self-reviewer complexPlan1 still gets execution license overwrite without proposal'
    );
    assert.equal(readProposal(dirs, cidSelf), null);

    const cidSub = 'conv_exit_sub_5';
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidSub,
          cwd: REPO,
          isSubagent: true,
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan1 } },
        },
        hookOpts()
      ),
      { decision: 'allow' }
    );
    assert.equal(readProposal(dirs, cidSub), null);

    // 8. Semi mode allows and writes non-blocking plan proposal referencing saved plan snapshot
    const cidSemi = 'conv_exit_semi_6';
    fs.writeFileSync(
      dirs.quotaStateFile,
      JSON.stringify({ schema: 1, updatedAt: 980_000, claude: { fiveHourRemainingPct: 85, weeklyRemainingPct: 80 } })
    );
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'semi' }));
    assertAllowWithLicense(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: cidSemi,
          cwd: REPO,
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan1 } },
        },
        hookOpts()
      ),
      'semi-mode complexPlan1 receives execution license overwrite'
    );
    const semiProp = readProposal(dirs, cidSemi);
    assert.equal(semiProp?.kind, 'plan');
    assert.equal(semiProp?.dismissed, false);
    assert.ok(semiProp?.planFiles?.[0]?.includes(`${cidSemi}.plan-`));
  } finally {
    dirs.cleanup();
  }
});

test('resolveEffectiveGateMode unifies hook and preflight precedence across legacy evolution, inherit, user pins, and project off', () => {
  const dirs = makeTempDirs('og-eff-mode-');
  const tempRepo = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'og-eff-repo-')));
  try {
    execFileSync('git', ['-C', tempRepo, 'init', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const repoKey = realpathNative(path.join(tempRepo, '.git')).replace(/\\/g, '/').toLowerCase();
    const policyFile = path.join(dirs.stateDir, 'git-workflow-policy.json');
    const writePolicy = (entry) => {
      fs.writeFileSync(
        policyFile,
        JSON.stringify({
          schema: 1,
          defaultMode: 'observe',
          projects: {
            [repoKey]: {
              mode: 'worktree-only',
              profile: 'live-daemon',
              displayRoot: tempRepo,
              commonDir: path.join(tempRepo, '.git'),
              ...entry,
            },
          },
        })
      );
    };
    const commonOpts = makeHookOpts(dirs, 990_000)();
    const complexPlan =
      '# Effective Mode Plan\n1. Update studio/a.mjs\n2. Update studio/b.mjs\n3. Update test/c.test.mjs\n4. Run tests';

    writeQuota(dirs, { claude: { fiveHourRemainingPct: 85, weeklyRemainingPct: 80 } }, 990_000);
    writePrefs(dirs, { opusGateMode: 'auto' });

    // 1. Legacy evolution entry (`overrideReason: 'evolution:...'` + `gates.review: 'semi'` without reviewSource) inherits global 'auto'
    writePolicy({ overrideReason: 'evolution:up:worktree-only', gates: { review: 'semi', shellLocks: 'hook' } });
    assert.deepEqual(resolveEffectiveGateMode({ opusGateMode: 'auto' }, tempRepo, dirs.stateDir), {
      mode: 'auto',
      source: 'global',
      projectMode: '',
    });
    assert.equal(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_eff_legacy_1',
          cwd: tempRepo,
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } },
        },
        commonOpts
      ).decision,
      'deny'
    );
    const pfLegacy = evaluatePreflight(
      { kind: 'plan', reason: 'Legacy evolution check', cid: 'conv_eff_legacy_pf_1', cwd: tempRepo },
      commonOpts
    );
    assert.equal(pfLegacy.action, 'run_swarm');
    assert.equal(pfLegacy.mode, 'auto');

    // 2. Explicit `review: 'inherit'` with `reviewSource: 'auto'` inherits global 'auto'
    writePolicy({ gates: { review: 'inherit', reviewSource: 'auto', shellLocks: 'hook' } });
    assert.deepEqual(resolveEffectiveGateMode({ opusGateMode: 'auto' }, tempRepo, dirs.stateDir), {
      mode: 'auto',
      source: 'global',
      projectMode: '',
    });
    assert.equal(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_eff_inherit_2',
          cwd: tempRepo,
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } },
        },
        commonOpts
      ).decision,
      'deny'
    );
    assert.equal(
      evaluatePreflight(
        { kind: 'plan', reason: 'Inherit global auto', cid: 'conv_eff_inherit_pf_2', cwd: tempRepo },
        commonOpts
      ).action,
      'run_swarm'
    );

    // 3. User-pinned `reviewSource: 'user'` ('semi') overrides global 'auto' in BOTH hook and preflight
    writePolicy({ gates: { review: 'semi', reviewSource: 'user', shellLocks: 'hook' } });
    assert.deepEqual(resolveEffectiveGateMode({ opusGateMode: 'auto' }, tempRepo, dirs.stateDir), {
      mode: 'semi',
      source: 'project',
      projectMode: 'semi',
    });
    const pinExit = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_eff_pin_3',
        cwd: tempRepo,
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } },
      },
      commonOpts
    );
    assert.equal(pinExit.decision, 'allow');
    assert.match(pinExit.overwrite?.plan || '', /Execution license:/);
    assert.equal(readProposal(dirs, 'conv_eff_pin_3')?.kind, 'plan');
    const pfPin = evaluatePreflight(
      { kind: 'plan', reason: 'User pinned semi', cid: 'conv_eff_pin_pf_3', cwd: tempRepo },
      commonOpts
    );
    assert.equal(pfPin.action, 'propose');
    assert.equal(pfPin.mode, 'semi');

    // 4. Project `review: 'off'` suppresses Opus review proposals/preflight while keeping zero-friction Fleet execution license
    writePolicy({ gates: { review: 'off', reviewSource: 'user', shellLocks: 'hook' } });
    assert.deepEqual(resolveEffectiveGateMode({ opusGateMode: 'auto' }, tempRepo, dirs.stateDir), {
      mode: 'off',
      source: 'project',
      projectMode: 'off',
    });
    const projOffExit = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_eff_off_4',
        cwd: tempRepo,
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } },
      },
      commonOpts
    );
    assert.equal(projOffExit.decision, 'allow');
    assert.match(projOffExit.overwrite?.plan || '', /Execution license:/);
    assert.equal(readProposal(dirs, 'conv_eff_off_4'), null);
    assert.deepEqual(
      evaluatePreflight(
        { kind: 'plan', reason: 'Project off check', cid: 'conv_eff_off_pf_4', cwd: tempRepo },
        commonOpts
      ),
      { action: 'skip', reason: 'project_mode_off', mode: 'off' }
    );

    // 5. Global 'off' overrides even user-pinned project 'auto' (Opus Review off; Fleet license keeps active only when maga-fleet installed)
    writePolicy({ gates: { review: 'auto', reviewSource: 'user', shellLocks: 'hook' } });
    fs.writeFileSync(dirs.studioPrefsFile, JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateMode: 'off' }));
    assert.deepEqual(resolveEffectiveGateMode({ opusGateMode: 'off' }, tempRepo, dirs.stateDir), {
      mode: 'off',
      source: 'global',
      projectMode: '',
    });
    const offWithFleet = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_eff_global_off_5',
        cwd: tempRepo,
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } },
      },
      commonOpts
    );
    assert.equal(offWithFleet.decision, 'allow');
    assert.match(offWithFleet.overwrite?.plan || '', /Execution license:/);
    assert.equal(readProposal(dirs, 'conv_eff_global_off_5'), null);
    assert.deepEqual(
      evaluateHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv_eff_global_off_5b',
          cwd: tempRepo,
          toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } },
        },
        { ...commonOpts, pluginsDir: dirs.stateDir }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluatePreflight(
        { kind: 'plan', reason: 'Global off wins', cid: 'conv_eff_global_off_pf_5', cwd: tempRepo },
        commonOpts
      ),
      { action: 'skip', reason: 'mode_off', mode: 'off' }
    );
  } finally {
    fs.rmSync(tempRepo, { recursive: true, force: true });
    dirs.cleanup();
  }
});

test('opus-gate-pill & autonomy-pill hold pending review proposals until subagents/agent finish and wait for user input', { skip: skipDom }, async () => {
  const cid = 'conv_busy_hold_777';
  const dom = makePillDom(cid);

  await withMockDom(dom, async () => {
    let fetchedCount = 0;
    window.__agProjectCall = async (action, payload) => {
      if (action === 'opus.status.get' || action === 'getOpusGateStatus') {
        if (payload?.cascadeId === cid) fetchedCount += 1;
        return {
          ok: true,
          pluginInstalled: true,
          quotaState: { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 90 } },
          proposal: payload?.cascadeId === cid ? { kind: 'risk', reason: 'High-risk file changes (auth.mjs)', diffHash: 'bh1', ts: Date.now() } : null,
        };
      }
      return { ok: false };
    };
    window.__ag_last_metrics = {
      cascadeId: cid,
      stats: { children: [{ id: 'sub-worker-1', agentName: 'research', running: true, killed: false }] },
    };

    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { opusGateMode: 'semi', opusGateModel: 'opus' } });
    let autonomy = null;
    const runtime = createOpusGatePillRuntime({
      studioPrefs,
      onStateChange: () => autonomy?.sync?.(),
    });
    autonomy = createAutonomyPillRuntime({ studioPrefs, reviewController: runtime });
    try {
      // Initial sync while background subagent is running: capsule stays calm idle, no premature review fetch
      runtime.sync();
      autonomy.sync();
      await tick(30);
      const pill = document.getElementById('agy-autonomy-pill');
      assert.ok(pill);
      assert.equal(pill.getAttribute('data-state'), 'idle');
      assert.equal(runtime.getSignal(cid).proposal, null);
      assert.equal(fetchedCount, 0);

      // Subagent completes and agent waits for user input -> settle timer fetches & surfaces review prompt
      window.__ag_last_metrics.stats.children = [
        { id: 'sub-worker-1', agentName: 'research', running: false, killed: false },
      ];
      runtime.sync();
      autonomy.sync();
      await tick(720);
      assert.equal(fetchedCount >= 1, true);
      assert.equal(runtime.getSignal(cid).proposal?.kind, 'risk');
      assert.equal(pill.getAttribute('data-state'), 'review');
    } finally {
      autonomy.dispose();
      runtime.dispose();
      studioPrefs.dispose();
    }
  });
});

test('gate-check & buildBoostHandoffBrief resolve 2-hop byTo/byFrom lineage, v3 charter fields & PreToolUse malformed JSON fail-open', async () => {
  const dirs = makeTempDirs('og-shadow-e2e-');
  try {
    const hop0 = 'conv_hop0_root';
    const hop1 = 'conv_hop1_mid';
    const hop2 = 'conv_hop2_tip';
    const hookOpts = makeHookOpts(dirs, 996_000);

    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'opus' });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 } }, 996_000);
    fs.mkdirSync(path.join(dirs.stateDir, 'lineage-v4'), { recursive: true });
    fs.mkdirSync(dirs.proposalsDir, { recursive: true });

    // Real production handoff-lineage.json schema ({ schema: 1, byFrom, byTo }) across 2 hops
    fs.writeFileSync(
      path.join(dirs.stateDir, 'handoff-lineage.json'),
      JSON.stringify({
        schema: 1,
        byFrom: {
          [hop0]: [{ toCid: hop1, title: 'Hop 1', ts: 1000, nonce: 'aaaa1111', compactionCount: 0 }],
          [hop1]: [{ toCid: hop2, title: 'Hop 2', ts: 2000, nonce: 'bbbb2222', compactionCount: 1 }],
        },
        byTo: {
          [hop1]: { fromCid: hop0, fromTitle: 'Root', ts: 1000, nonce: 'aaaa1111' },
          [hop2]: { fromCid: hop1, fromTitle: 'Hop 1', ts: 2000, nonce: 'bbbb2222' },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirs.stateDir, 'lineage-v4', `${hop0}.json`),
      JSON.stringify({
        schema: 4,
        cid: hop0,
        rootCid: hop0,
        phase: 'DISCUSS_PENDING',
        revision: 4,
        userGoalOverride: 'User fallback goal',
        derivedSummary: {
          distillVersion: 3,
          goal: 'Keep multi-hop lineage charter aligned across handoffs',
          guardrails: [
            { id: 'g1', rule: 'Never skip hermetic worktree tests' },
            { id: 'g2', rule: 'Preserve zero-CoT privacy' },
          ],
        },
      }),
      'utf8'
    );

    // 1. Stop hook on hop2 walks 2 hops back to hop0 v4 doc and detects DISCUSS_PENDING
    const stopRes = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: hop2, terminationReason: 'NO_TOOL_CALL' },
      hookOpts()
    );
    assert.equal(stopRes.decision, 'continue');
    assert.match(stopRes.reason || '', /\[MAGA Review Gate · plan\].*DISCUSS_PENDING/);

    // Verify <cid>--<wtHash>.json cachedStatusPreview.summary.phase & handoff-lineage edgeMeta.phase trigger DISCUSS_PENDING
    const cidV4Preview = 'conv_v4_preview_discuss';
    fs.writeFileSync(
      path.join(dirs.stateDir, 'lineage-v4', `${cidV4Preview}--wt1234.json`),
      JSON.stringify({
        schema: 4,
        cid: cidV4Preview,
        rootCid: cidV4Preview,
        revision: 1,
        cachedStatusPreview: { summary: { phase: 'DISCUSS_PENDING' } },
      }),
      'utf8'
    );
    const stopPreview = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidV4Preview, terminationReason: 'NO_TOOL_CALL' },
      hookOpts()
    );
    assert.equal(stopPreview.decision, 'continue');
    assert.match(stopPreview.reason || '', /\[MAGA Review Gate · plan\].*DISCUSS_PENDING/);

    // Legacy lineage-charter/ alone must NOT trigger DISCUSS_PENDING; handoff-lineage edgeMeta.phase MUST trigger
    const cidLegacyIgnored = 'conv_legacy_ignored_dp';
    fs.mkdirSync(path.join(dirs.stateDir, 'lineage-charter'), { recursive: true });
    fs.writeFileSync(
      path.join(dirs.stateDir, 'lineage-charter', `${cidLegacyIgnored}.json`),
      JSON.stringify({ schema: 1, rootCid: cidLegacyIgnored, phase: 'DISCUSS_PENDING', revision: 3 }),
      'utf8'
    );
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'Stop', conversationId: cidLegacyIgnored, terminationReason: 'NO_TOOL_CALL' }, hookOpts()),
      {}
    );
    const cidEdgeRoot = 'conv_edge_root_nodoc';
    const cidEdgeDiscuss = 'conv_edge_discuss_dp';
    fs.writeFileSync(
      path.join(dirs.stateDir, 'handoff-lineage.json'),
      JSON.stringify({
        schema: 1,
        byFrom: { [cidEdgeRoot]: [{ toCid: cidEdgeDiscuss, ts: 3000, phase: 'DISCUSS_PENDING' }] },
        byTo: { [cidEdgeDiscuss]: { fromCid: cidEdgeRoot, ts: 3000, phase: 'DISCUSS_PENDING' } },
      }),
      'utf8'
    );
    const stopEdge = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: cidEdgeDiscuss, terminationReason: 'NO_TOOL_CALL' },
      hookOpts()
    );
    assert.equal(stopEdge.decision, 'continue');
    assert.match(stopEdge.reason || '', /\[MAGA Review Gate · plan\].*DISCUSS_PENDING/);

    // Cycle guard: corrupted cycle in byTo terminates safely without infinite loop
    const cycleA = 'conv_cycle_a';
    const cycleB = 'conv_cycle_b';
    fs.writeFileSync(
      path.join(dirs.stateDir, 'handoff-lineage.json'),
      JSON.stringify({
        schema: 1,
        byFrom: { [cycleA]: [{ toCid: cycleB, ts: 1 }], [cycleB]: [{ toCid: cycleA, ts: 2 }] },
        byTo: { [cycleA]: { fromCid: cycleB, ts: 2 }, [cycleB]: { fromCid: cycleA, ts: 1 } },
      }),
      'utf8'
    );
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'Stop', conversationId: cycleA, terminationReason: 'NO_TOOL_CALL' }, hookOpts()),
      {}
    );

    // Restore 2-hop lineage and check buildBoostHandoffBrief reading v3 derivedSummary.goal + guardrails[].rule
    fs.writeFileSync(
      path.join(dirs.stateDir, 'handoff-lineage.json'),
      JSON.stringify({
        schema: 1,
        byFrom: {
          [hop0]: [{ toCid: hop1, title: 'Hop 1', ts: 1000 }],
          [hop1]: [{ toCid: hop2, title: 'Hop 2', ts: 2000 }],
        },
        byTo: {
          [hop1]: { fromCid: hop0, fromTitle: 'Root', ts: 1000 },
          [hop2]: { fromCid: hop1, fromTitle: 'Hop 1', ts: 2000 },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirs.proposalsDir, `${hop2}.json`),
      JSON.stringify({
        kind: 'debug',
        escalationRung: 2,
        recommendBoost: true,
        errorSig: 'ERR_LINEAGE_SCHEMA',
        errorSigCount: 4,
        ts: Date.now(),
        dismissed: false,
      }),
      'utf8'
    );
    const briefRes = await buildBoostHandoffBrief(
      { cascadeId: hop2 },
      { stateDir: dirs.stateDir, proposalsDir: dirs.proposalsDir, allowAnyDir: true }
    );
    assert.equal(briefRes.ok, true);
    assert.match(briefRes.brief, /Keep multi-hop lineage charter aligned across handoffs/);
    assert.match(briefRes.brief, /Never skip hermetic worktree tests/);
    assert.match(briefRes.brief, /Preserve zero-CoT privacy/);

    // Also verify userGoalOverride + charter.guardrails[].rule fallback when derivedSummary absent (on hop0 itself)
    fs.writeFileSync(
      path.join(dirs.stateDir, 'lineage-v4', `${hop0}.json`),
      JSON.stringify({
        schema: 4,
        cid: hop0,
        rootCid: hop0,
        userGoalOverride: 'User pinned v3 goal override',
        guardrails: [{ hopCid: hop0, stepIdx: 1, rule: 'Stay inside sibling worktree' }],
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirs.proposalsDir, `${hop0}.json`),
      JSON.stringify({ kind: 'debug', errorSig: 'ERR_ROOT_FALLBACK', errorSigCount: 3, ts: Date.now(), dismissed: false }),
      'utf8'
    );
    const rootBrief = await buildBoostHandoffBrief(
      { cascadeId: hop0 },
      { stateDir: dirs.stateDir, proposalsDir: dirs.proposalsDir, allowAnyDir: true }
    );
    assert.match(rootBrief.brief, /User pinned v3 goal override/);
    assert.match(rootBrief.brief, /Stay inside sibling worktree/);

    // 2. CLI subprocess malformed JSON fail-open: PreToolUse emits {"decision":"allow"}, non-PreToolUse emits {}
    const gateCliPath = path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs');
    const preMalformed = spawnSync(process.execPath, [gateCliPath], {
      input: '{"hookEventName":"PreToolUse", broken',
      encoding: 'utf8',
      env: { ...process.env, ANTI_CLAUDE_STATE_DIR: dirs.stateDir },
    });
    assert.equal(preMalformed.status, 0);
    assert.deepEqual(JSON.parse(preMalformed.stdout.trim()), { decision: 'allow' });

    const stopMalformed = spawnSync(process.execPath, [gateCliPath], {
      input: '{"hookEventName":"Stop", broken',
      encoding: 'utf8',
      env: { ...process.env, ANTI_CLAUDE_STATE_DIR: dirs.stateDir },
    });
    assert.equal(stopMalformed.status, 0);
    assert.deepEqual(JSON.parse(stopMalformed.stdout.trim()), {});
  } finally {
    dirs.cleanup();
  }
});
