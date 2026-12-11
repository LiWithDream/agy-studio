/**
 * Hermetic regression suite for AGY Studio Workspace Hygiene v2 & Maintenance (`maintenance-service.mjs`):
 * - `prefs-schema.mjs` `maintenanceDigestEnabled` defaults & sanitization + opt-out gate
 * - Daily 0-LLM maintenance: stale/merged chat reconciliation (72h idle + commit age gate, dirty worktree exclusion,
 *   annotations, subagent, running, active cron, 25 cap), clean merged/squash-merged orphan worktrees,
 *   zero default `gh` calls (`includeRemotePrs: true` opt-in), guard friction
 * - Canonical `git-common-dir` repo identity, real-time `structuralRot` cache invalidation, per-item fingerprint
 *   dismissals (`chat:`, `wt:`, `rot:`), server-side TOCTOU `removeOrphanWorktree` (branch preserved),
 *   reversible `archive`/`unarchive` round-trip with 24h persistent receipts, and `studio/cli.mjs maintain --undo`
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir } from './helpers/tmp.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite'));
} catch {}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO, 'studio', 'cli.mjs');

const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'shared', 'prefs-schema.mjs')).href
);

const {
  DAILY_CADENCE_MS,
  MAINTENANCE_RPC_ACTIONS,
  MERGED_CHAT_IDLE_MS,
  WEEKLY_CADENCE_MS,
  archiveStaleConversations,
  computeActionableCount,
  dismissMaintenanceItem,
  getMaintenanceDigest,
  getScopedMaintenanceDigestAsync,
  handleMaintenanceRpc,
  invalidateRuleHealthCache,
  recordMaintenanceArchiveReceipt,
  removeOrphanWorktree,
  resolveCanonicalRepoRoot,
  runMaintenanceTick,
  snoozeMaintenanceDigest,
  unarchiveConversations,
} = await import(pathToFileURL(path.join(REPO, 'studio', 'daemon', 'maintenance-service.mjs')).href);

const DEFAULT_GIT_COMMIT_MS = 1_760_000_000_000 - 10 * 86_400_000;

function createGitEnv(commitMs = DEFAULT_GIT_COMMIT_MS) {
  const sec = Math.floor((Number(commitMs) || DEFAULT_GIT_COMMIT_MS) / 1000);
  const dateStr = `${sec} +0000`;
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_AUTHOR_DATE: dateStr,
    GIT_COMMITTER_DATE: dateStr,
  };
}

function runGitSync(cwd, args, commitMs = DEFAULT_GIT_COMMIT_MS) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: createGitEnv(commitMs),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createSandbox(t) {
  const root = makeTempDir('agy-maint-test-', t);
  const antigravityDir = path.join(root, 'antigravity');
  const stateDir = path.join(antigravityDir, 'anti-claude');
  const brainDir = path.join(antigravityDir, 'brain');
  const conversationsDir = path.join(antigravityDir, 'conversations');
  const annotationsDir = path.join(antigravityDir, 'annotations');
  const nativeProjectsDir = path.join(stateDir, 'native-projects');
  const convWtDir = path.join(stateDir, 'conv-worktrees');
  const anchorDataDir = path.join(stateDir, 'plugin-data', 'maga-anchors');
  const repoRoot = path.join(root, 'repo');

  for (const d of [
    antigravityDir,
    stateDir,
    brainDir,
    conversationsDir,
    annotationsDir,
    nativeProjectsDir,
    convWtDir,
    anchorDataDir,
    repoRoot,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  runGitSync(repoRoot, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Demo\n', 'utf8');
  fs.writeFileSync(
    path.join(repoRoot, 'CHANGELOG.md'),
    '# Changelog\n\n## [Unreleased]\n\n### Added\n- Item one\n- Item two\n\n## [1.0.0] - 2026-11-01\n- Initial release\n',
    'utf8'
  );
  runGitSync(repoRoot, ['add', '.']);
  runGitSync(repoRoot, ['commit', '-m', 'chore: init']);
  runGitSync(repoRoot, ['tag', '-a', 'v1.0.0', '-m', 'v1.0.0']);

  // Create a merged feature branch + delete-only branch, plus 2 post-tag commits
  runGitSync(repoRoot, ['checkout', '-b', 'feat/merged-chat']);
  fs.writeFileSync(path.join(repoRoot, 'feat1.txt'), 'a\n', 'utf8');
  runGitSync(repoRoot, ['add', 'feat1.txt']);
  runGitSync(repoRoot, ['commit', '-m', 'feat: chat 1']);
  runGitSync(repoRoot, ['checkout', 'main']);
  runGitSync(repoRoot, ['merge', '--no-ff', 'feat/merged-chat', '-m', 'merge feat/merged-chat']);

  // Orphan clean merged worktree (aged >24h so fresh 0-commit worktree guard doesn't skip it)
  const wtCleanOrphan = path.join(root, 'wt-clean-orphan');
  runGitSync(repoRoot, ['worktree', 'add', '-b', 'feat/orphan-clean', wtCleanOrphan, 'main']);
  const agedSec = Math.floor(DEFAULT_GIT_COMMIT_MS / 1000);
  fs.utimesSync(path.join(wtCleanOrphan, '.git'), agedSec, agedSec);
  fs.utimesSync(wtCleanOrphan, agedSec, agedSec);
  // Dirty merged worktree (must NOT be flagged)
  const wtDirty = path.join(root, 'wt-dirty-merged');
  runGitSync(repoRoot, ['worktree', 'add', '-b', 'feat/dirty-merged', wtDirty, 'main']);
  fs.writeFileSync(path.join(wtDirty, 'scratch.tmp'), 'dirty\n', 'utf8');
  // Unmerged clean worktree (must NOT be flagged)
  const wtUnmerged = path.join(root, 'wt-unmerged');
  runGitSync(repoRoot, ['worktree', 'add', '-b', 'feat/unmerged', wtUnmerged, 'main']);
  fs.writeFileSync(path.join(wtUnmerged, 'wip.txt'), 'wip\n', 'utf8');
  runGitSync(wtUnmerged, ['add', 'wip.txt']);
  runGitSync(wtUnmerged, ['commit', '-m', 'wip']);

  return {
    root,
    antigravityDir,
    stateDir,
    brainDir,
    conversationsDir,
    annotationsDir,
    nativeProjectsDir,
    convWtDir,
    anchorDataDir,
    repoRoot,
    wtCleanOrphan,
    wtDirty,
    wtUnmerged,
    baseOpts: {
      stateDir,
      antigravityDir,
      brainDir,
      conversationsDir,
      annotationsDir,
      nativeProjectsDir,
      convWtDir,
      authorizedDirs: [repoRoot],
    },
  };
}

function encodeField2(fieldNo, strVal) {
  const tag = (fieldNo << 3) | 2;
  const body = Buffer.from(String(strVal), 'utf8');
  const lenBytes = [];
  let len = body.length;
  while (len >= 0x80) {
    lenBytes.push((len & 0x7f) | 0x80);
    len >>= 7;
  }
  lenBytes.push(len);
  return Buffer.concat([Buffer.from([tag]), Buffer.from(lenBytes), body]);
}

function writeSubagentDb(conversationsDir, cid, parentCid) {
  if (!DatabaseSync) return false;
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
    const blob = encodeField2(5, parentCid);
    db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(blob);
    return true;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

test('prefs-schema defaults and maintenanceDigestEnabled opt-out gate', async (t) => {
  assert.equal(DEFAULT_STUDIO_PREFS.maintenanceDigestEnabled, true);
  assert.equal(sanitizeStudioPrefs({ maintenanceDigestEnabled: false }).maintenanceDigestEnabled, false);
  assert.equal(sanitizeStudioPrefs({ maintenanceDigestEnabled: 'bad' }).maintenanceDigestEnabled, true);

  const sb = createSandbox(t);
  fs.writeFileSync(
    path.join(sb.stateDir, 'studio-prefs.json'),
    JSON.stringify({ schema: 2, maintenanceDigestEnabled: false }),
    'utf8'
  );

  let gitCalled = 0;
  const disabledRes = await runMaintenanceTick({
    ...sb.baseOpts,
    execGitImpl: async () => {
      gitCalled += 1;
      return '';
    },
    conversations: [],
  });
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.skipped, 'disabled');
  assert.equal(disabledRes.enabled, false);
  assert.equal(gitCalled, 0);

  const rpcDisabled = await handleMaintenanceRpc('refreshMaintenanceDigest', {}, { ...sb.baseOpts, conversations: [] });
  assert.equal(rpcDisabled.skipped, 'disabled');
  assert.equal(rpcDisabled.enabled, false);

  const forcedRes = await runMaintenanceTick({
    ...sb.baseOpts,
    force: true,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
    conversations: [],
  });
  assert.equal(forcedRes.ok, true);
  assert.equal(forcedRes.enabled, false);
  assert.ok(forcedRes.generatedAtMs > 0);
});

test('daily 0-LLM maintenance: stale/merged reconciliation, exclusions, orphan worktrees, release/PR radar, friction, cadence & mutex', async (t) => {
  const sb = createSandbox(t);
  const now = 1_760_000_000_000;
  const dayMs = 86_400_000;

  const cidMerged = '11111111-1111-4111-8111-111111111101';
  const cidDeleted = '11111111-1111-4111-8111-111111111102';
  const cidStale = '11111111-1111-4111-8111-111111111103';
  const cidRecent = '11111111-1111-4111-8111-111111111104';
  const cidArchivedPb = '11111111-1111-4111-8111-111111111105';
  const cidRunning = '11111111-1111-4111-8111-111111111106';
  const cidSubProp = '11111111-1111-4111-8111-111111111107';
  const cidSubDb = '11111111-1111-4111-8111-111111111108';
  const cidCron = '11111111-1111-4111-8111-111111111109';
  const cidDaemon = '11111111-1111-4111-8111-111111111110';
  const cidKilledCron = '11111111-1111-4111-8111-111111111111';
  const cidRetiredCron = '11111111-1111-4111-8111-111111111112';

  // Worktree bindings (idle >= 72h for merged chats)
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidMerged}.json`),
    JSON.stringify({ worktreePath: sb.wtCleanOrphan, branch: 'feat/merged-chat', repoRoot: sb.repoRoot, updatedAt: now - 4 * dayMs })
  );
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidDeleted}.json`),
    JSON.stringify({ worktreePath: path.join(sb.root, 'gone-wt'), branch: 'feat/deleted-branch', repoRoot: sb.repoRoot, updatedAt: now - 4 * dayMs })
  );

  // Archived pbtxt
  fs.writeFileSync(path.join(sb.annotationsDir, `${cidArchivedPb}.pbtxt`), 'title: "old"\narchived: true\n', 'utf8');

  // Subagent SQLite DB
  const hasSqlite = writeSubagentDb(sb.conversationsDir, cidSubDb, cidMerged);

  // Anchor cron states
  fs.writeFileSync(
    path.join(sb.anchorDataDir, `${cidCron}.json`),
    JSON.stringify({ knownCronTaskIds: { [`${cidCron}/task-1`]: { cron: true, daemon: false } }, zombieCronDenyCount: 2 })
  );
  fs.writeFileSync(
    path.join(sb.anchorDataDir, `${cidDaemon}.json`),
    JSON.stringify({ knownCronTaskIds: { [`${cidDaemon}/task-1`]: { cron: false, daemon: true } }, zombieCronDenyCount: 3 })
  );
  fs.writeFileSync(
    path.join(sb.anchorDataDir, `${cidKilledCron}.json`),
    JSON.stringify({
      knownCronTaskIds: { [`${cidKilledCron}/task-1`]: { cron: true, daemon: false } },
      killedCronTaskIds: { [`${cidKilledCron}/task-1`]: now - 1000 },
    })
  );
  fs.writeFileSync(
    path.join(sb.anchorDataDir, `${cidRetiredCron}.json`),
    JSON.stringify({
      knownCronTaskIds: { [`${cidRetiredCron}/task-1`]: { cron: true, daemon: false } },
      retiredParentSchedules: { toCid: cidStale, retiredAt: now - 1000 },
    })
  );

  // Guard fatigue bursts (>= 3 within 24h)
  fs.writeFileSync(
    path.join(sb.stateDir, 'guard-fatigue-events.json'),
    JSON.stringify({
      schema: 1,
      events: [
        { ts: now - 1000, cid: 'c1', ruleId: 'rule_burst', tool: 'edit_file' },
        { ts: now - 2000, cid: 'c2', ruleId: 'rule_burst', tool: 'edit_file' },
        { ts: now - 3000, cid: 'c3', ruleId: 'rule_burst', tool: 'write_file' },
        { ts: now - 1000, cid: 'c1', ruleId: 'rule_minor', tool: 'run_command' },
        { ts: now - 2000, cid: 'c2', ruleId: 'rule_minor', tool: 'run_command' },
        { ts: now - 30 * 3600_000, cid: 'c1', ruleId: 'rule_old', tool: 'run_command' },
        { ts: now - 31 * 3600_000, cid: 'c2', ruleId: 'rule_old', tool: 'run_command' },
        { ts: now - 32 * 3600_000, cid: 'c3', ruleId: 'rule_old', tool: 'run_command' },
      ],
    })
  );

  const conversations = [
    { id: cidMerged, title: 'Merged feature', lastModifiedTime: new Date(now - 4 * dayMs).toISOString() },
    { id: cidDeleted, title: 'Deleted branch', lastModifiedTime: new Date(now - 4 * dayMs).toISOString() },
    { id: cidStale, title: 'Old stale chat', lastModifiedTime: new Date(now - 16 * dayMs).toISOString() },
    { id: cidRecent, title: 'Recent chat', lastModifiedTime: new Date(now - 2 * dayMs).toISOString() },
    { id: cidArchivedPb, title: 'Archived pbtxt', lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidRunning, title: 'Running chat', runState: 'RUN_STATE_RUNNING', lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidSubProp, title: 'Subagent prop', parentConversationId: cidMerged, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidSubDb, title: 'Subagent db', lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidCron, title: 'Active cron', lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidDaemon, title: 'Daemon cron', lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidKilledCron, title: 'Killed cron stale', lastModifiedTime: new Date(now - 18 * dayMs).toISOString() },
    { id: cidRetiredCron, title: 'Retired cron stale', lastModifiedTime: new Date(now - 18 * dayMs).toISOString() },
  ];

  // 1. Default daily tick makes 0 gh calls (even if execGhImpl throws)
  let defaultGhCalls = 0;
  const resNoGh = await runMaintenanceTick({
    ...sb.baseOpts,
    now,
    conversations,
    execGhImpl: async () => {
      defaultGhCalls += 1;
      throw new Error('ENOENT gh');
    },
  });
  assert.equal(resNoGh.ok, true);
  assert.equal(defaultGhCalls, 0, 'default daily tick must make 0 gh calls');
  assert.equal(resNoGh.releaseRadar.length, 1);
  assert.equal(resNoGh.releaseRadar[0].ghAvailable, false);
  assert.deepEqual(resNoGh.releaseRadar[0].openPrs, []);
  assert.equal(resNoGh.releaseRadar[0].unreleasedCount, 2);
  assert.equal(resNoGh.releaseRadar[0].latestTag, 'v1.0.0');
  assert.equal(resNoGh.releaseRadar[0].commitsSinceTag, 2);

  // Verify staleChats inclusions/exclusions
  const staleById = new Map(resNoGh.staleChats.map((c) => [c.cid, c]));
  assert.equal(staleById.get(cidMerged)?.reason, 'merged');
  assert.equal(staleById.get(cidDeleted)?.reason, 'merged');
  assert.equal(staleById.get(cidStale)?.reason, 'stale');
  assert.equal(staleById.get(cidStale)?.ageDays, 16);
  assert.equal(staleById.has(cidKilledCron), true);
  assert.equal(staleById.has(cidRetiredCron), true);
  assert.equal(staleById.has(cidRecent), false);
  assert.equal(staleById.has(cidArchivedPb), false);
  assert.equal(staleById.has(cidRunning), false);
  assert.equal(staleById.has(cidSubProp), false);
  if (hasSqlite) assert.equal(staleById.has(cidSubDb), false);
  assert.equal(staleById.has(cidCron), false);
  assert.equal(staleById.has(cidDaemon), false);

  // Verify clean merged orphan worktrees (dirty and unmerged excluded, and worktrees NOT deleted by tick)
  assert.equal(resNoGh.orphanWorktrees.length, 1);
  assert.equal(resNoGh.orphanWorktrees[0].repoRoot, sb.repoRoot);
  assert.equal(resNoGh.orphanWorktrees[0].canonicalRepoRoot, sb.repoRoot);
  assert.equal(resNoGh.orphanWorktrees[0].worktreePath, sb.wtCleanOrphan);
  assert.equal(resNoGh.orphanWorktrees[0].branch, 'feat/orphan-clean');
  assert.equal(resNoGh.orphanWorktrees[0].mergeKind, 'merged');
  assert.match(resNoGh.orphanWorktrees[0].fingerprint, /^wt:[0-9a-f]{12}$/);
  assert.equal(fs.existsSync(sb.wtCleanOrphan), true, 'tick must NEVER delete orphan worktrees');
  assert.equal(fs.existsSync(sb.wtDirty), true);
  assert.equal(fs.existsSync(sb.wtUnmerged), true);

  // Verify guard friction rollup
  assert.equal(resNoGh.guardFriction.zombieCronDenies, 5);
  assert.deepEqual(resNoGh.guardFriction.recentBursts, [
    { ruleId: 'rule_burst', count: 3, tool: 'write_file' },
  ]);

  // 2. Daily cadence skips within 24h without running gh again
  let ghAuthCalls = 0;
  const cadenceSkip = await runMaintenanceTick({
    ...sb.baseOpts,
    now: now + 60_000,
    conversations,
    includeRemotePrs: true,
    execGhImpl: async () => {
      ghAuthCalls += 1;
      return { ok: true, code: 0, stdout: '' };
    },
  });
  assert.equal(cadenceSkip.skipped, 'cadence');
  assert.equal(ghAuthCalls, 0);

  // 3. inFlight mutex coalesces concurrent ticks + gh pr list ONLY when includeRemotePrs: true
  let ghAuthCount = 0;
  const ghMock = async (args) => {
    await new Promise((r) => setTimeout(r, 20));
    if (args[0] === 'auth') {
      ghAuthCount += 1;
      return { ok: true, code: 0, stdout: 'Logged in' };
    }
    if (args[0] === 'pr') {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify([{ number: 42, title: 'Fix maintenance radar', url: 'https://github.com/org/repo/pull/42', updatedAt: '2026-12-06T00:00:00Z' }]),
      };
    }
    return { ok: false, code: 1, stdout: '' };
  };
  const [r1, r2] = await Promise.all([
    runMaintenanceTick({ ...sb.baseOpts, force: true, includeRemotePrs: true, now: now + 120_000, conversations, execGhImpl: ghMock }),
    runMaintenanceTick({ ...sb.baseOpts, force: true, includeRemotePrs: true, now: now + 120_000, conversations, execGhImpl: ghMock }),
  ]);
  assert.equal(ghAuthCount, 1, 'concurrent runMaintenanceTick calls must coalesce via inFlight mutex');
  assert.equal(r1.releaseRadar[0].ghAvailable, true);
  assert.equal(r1.releaseRadar[0].openPrs.length, 1);
  assert.equal(r1.releaseRadar[0].openPrs[0].number, 42);
  assert.deepEqual(r2, r1);

  // 4. Stale chat list capped at 25
  const manyStale = Array.from({ length: 35 }, (_, idx) => ({
    id: `22222222-2222-4222-8222-${String(idx).padStart(12, '0')}`,
    title: `Stale ${idx}`,
    lastModifiedTime: new Date(now - (20 + idx) * dayMs).toISOString(),
  }));
  const cappedRes = await runMaintenanceTick({
    ...sb.baseOpts,
    force: true,
    now,
    conversations: manyStale,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });
  assert.equal(cappedRes.staleChats.length, 25);
});

test('weekly 0-LLM learn-harvest v2 rollup cadence & standalone fallback', async (t) => {
  const sb = createSandbox(t);
  const now = 1_760_000_000_000;
  const cidTop = '33333333-3333-4333-8333-333333333301';
  const cidSub = '33333333-3333-4333-8333-333333333302';

  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidTop}.json`),
    JSON.stringify({ worktreePath: sb.repoRoot, branch: 'main', repoRoot: sb.repoRoot, updatedAt: now - 1000 })
  );

  let rotCalls = 0;
  let pairCalls = 0;
  const learnHarvestImpl = {
    scanRuleStructuralRot: async () => {
      rotCalls += 1;
      return [{ file: 'AGENTS.md', kind: 'stale_ref', detail: 'missing path' }];
    },
    extractCorrectionOutcomePairs: async (cid) => {
      pairCalls += 1;
      return cid === cidTop ? [{ correction: 'use -R', outcome: 'passed' }, { correction: 'stay in wt', outcome: 'passed' }] : [];
    },
  };

  const convs = [
    { id: cidTop, title: 'Top chat', lastModifiedTime: new Date(now - 1000).toISOString() },
    { id: cidSub, title: 'Child chat', parentConversationId: cidTop, lastModifiedTime: new Date(now - 1000).toISOString() },
  ];

  // Initial tick runs weekly rollup
  const w1 = await runMaintenanceTick({
    ...sb.baseOpts,
    now,
    conversations: convs,
    learnHarvestImpl,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });
  assert.equal(rotCalls, 1);
  assert.equal(pairCalls, 1);
  assert.equal(w1.learnRadar.length, 1);
  assert.equal(w1.learnRadar[0].correctionPairCount, 2);
  assert.equal(w1.learnRadar[0].structuralRotCount, 1);
  assert.equal(w1.learnRadar[0].structuralRotFindings.length, 1);

  // +2 days: daily runs, weekly skips & preserves prior learnRadar
  const w2 = await runMaintenanceTick({
    ...sb.baseOpts,
    now: now + 2 * DAILY_CADENCE_MS,
    conversations: convs,
    learnHarvestImpl,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });
  assert.equal(rotCalls, 1);
  assert.equal(pairCalls, 1);
  assert.equal(w2.learnRadar[0].correctionPairCount, 2);
  assert.equal(w2.learnRadar[0].structuralRotCount, 1);

  // +7 days: weekly correction-pair harvest re-runs, while deterministic ruleHealth hits real-time cache until HEAD/docs/learn-state change
  await runMaintenanceTick({
    ...sb.baseOpts,
    now: now + WEEKLY_CADENCE_MS,
    conversations: convs,
    learnHarvestImpl,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });
  assert.equal(rotCalls, 1, 'unchanged HEAD/docs/learn-state hits real-time structuralRot cache');
  assert.equal(pairCalls, 2);

  // Standalone dynamic import of real ./learn-harvest.mjs detects real structural rot + correction pairs
  const deletedFile = path.join(sb.repoRoot, 'src', 'obsolete.mjs');
  fs.mkdirSync(path.dirname(deletedFile), { recursive: true });
  fs.writeFileSync(deletedFile, 'export const old = 1;\n', 'utf8');
  runGitSync(sb.repoRoot, ['add', 'src/obsolete.mjs']);
  runGitSync(sb.repoRoot, ['commit', '-m', 'add obsolete']);
  runGitSync(sb.repoRoot, ['rm', 'src/obsolete.mjs']);
  runGitSync(sb.repoRoot, ['commit', '-m', 'remove obsolete']);
  fs.writeFileSync(path.join(sb.repoRoot, 'AGENTS.md'), '# Rules\nCheck `src/obsolete.mjs` before edits.\n', 'utf8');

  const logFile = path.join(sb.brainDir, cidTop, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(
    logFile,
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-06T00:00:00Z', content: 'Update README' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-06T00:01:00Z', thinking: 'SECRET_COT', tool_calls: [{ id: 'e1', name: 'edit_file', args: { Path: path.join(sb.repoRoot, 'README.md') } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'e1', created_at: '2026-12-06T00:01:05Z', content: 'OK' }),
      JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-06T00:02:00Z', content: 'Do not edit README directly, update docs/guide.md instead' }),
    ].join('\n') + '\n',
    'utf8'
  );

  const standalone = await runMaintenanceTick({
    ...sb.baseOpts,
    force: true,
    now: now + WEEKLY_CADENCE_MS + 1000,
    conversations: convs,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });
  assert.equal(standalone.ok, true);
  assert.equal(standalone.learnRadar.length, 1);
  assert.equal(standalone.learnRadar[0].structuralRotCount, 1);
  assert.equal(standalone.learnRadar[0].structuralRotFindings[0].missingPath, 'src/obsolete.mjs');
  assert.equal(standalone.learnRadar[0].correctionPairCount, 1);
  assert.equal(JSON.stringify(standalone).includes('SECRET_COT'), false);
});

test('snoozeMaintenanceDigest and archiveStaleConversations (dryRun, needs_window, UpdateConversation top-level & nested)', async (t) => {
  const sb = createSandbox(t);
  const now = 1_760_000_000_000;
  const cid1 = '44444444-4444-4444-8444-444444444401';
  const cid2 = '44444444-4444-4444-8444-444444444402';
  const cidSub = '44444444-4444-4444-8444-444444444403';
  const cidCron = '44444444-4444-4444-8444-444444444404';

  fs.writeFileSync(
    path.join(sb.anchorDataDir, `${cidCron}.json`),
    JSON.stringify({ knownCronTaskIds: { [`${cidCron}/task-1`]: { cron: true } } })
  );

  const conversations = [
    { id: cid1, title: 'Stale one', lastModifiedTime: new Date(now - 20 * 86400_000).toISOString() },
    { id: cid2, title: 'Stale two', lastModifiedTime: new Date(now - 21 * 86400_000).toISOString() },
    { id: cidSub, title: 'Subagent', parentConversationId: cid1, lastModifiedTime: new Date(now - 20 * 86400_000).toISOString() },
    { id: cidCron, title: 'Cron', lastModifiedTime: new Date(now - 20 * 86400_000).toISOString() },
  ];

  await runMaintenanceTick({
    ...sb.baseOpts,
    now,
    conversations,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });

  // Snooze persistence & expiry
  const snz = snoozeMaintenanceDigest({ days: 7 }, { ...sb.baseOpts, now });
  assert.equal(snz.ok, true);
  assert.equal(snz.snoozed, true);
  assert.equal(snz.snoozedUntilMs, now + 7 * DAILY_CADENCE_MS);
  assert.equal(getMaintenanceDigest({ ...sb.baseOpts, now: now + 3 * DAILY_CADENCE_MS }).snoozed, true);
  assert.equal(getMaintenanceDigest({ ...sb.baseOpts, now: now + 8 * DAILY_CADENCE_MS }).snoozed, false);

  // dryRun excludes subagent & active cron even when explicitly passed
  const dryRes = await archiveStaleConversations(
    { cids: [cid1, cid2, cidSub, cidCron], dryRun: true },
    { ...sb.baseOpts, conversations }
  );
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.deepEqual(dryRes.candidates, [cid1, cid2]);
  assert.deepEqual(dryRes.archived, []);
  assert.deepEqual(
    dryRes.skipped.map((s) => s.reason),
    ['subagent', 'active_cron']
  );

  // Missing or non-loopback lsAddress -> needs_window (explicitly isolated from host process.env)
  const noWin = await archiveStaleConversations(
    { cids: [cid1] },
    { ...sb.baseOpts, conversations, lsAddress: '', csrfToken: '' }
  );
  assert.equal(noWin.ok, false);
  assert.equal(noWin.reason, 'needs_window');

  const noCsrf = await archiveStaleConversations(
    { cids: [cid1] },
    { ...sb.baseOpts, conversations, lsAddress: '127.0.0.1:45454', csrfToken: '' }
  );
  assert.equal(noCsrf.ok, false);
  assert.equal(noCsrf.reason, 'needs_window');

  const badHost = await archiveStaleConversations(
    { cids: [cid1] },
    { ...sb.baseOpts, conversations, lsAddress: 'example.invalid:8080', csrfToken: 'tok' }
  );
  assert.equal(badHost.ok, false);
  assert.equal(badHost.reason, 'needs_window');

  // Valid apply sends UpdateConversation (never DeleteConversation) & parses both top-level and nested responses
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const reqCid = JSON.parse(init.body).conversationId;
    if (reqCid === cid1) {
      return { ok: true, status: 200, json: async () => ({ annotations: { archived: true } }) };
    }
    return { ok: true, status: 200, json: async () => ({ conversation: { id: reqCid, annotations: { archived: true } } }) };
  };
  const applied = await archiveStaleConversations(
    { cids: [cid1, cid2, cidSub, cidCron] },
    { ...sb.baseOpts, conversations, lsAddress: '127.0.0.1:45454', csrfToken: 'csrf-xyz', fetchImpl }
  );
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.archived, [cid1, cid2]);
  assert.equal(calls.length, 2);
  assert.equal(calls.every((c) => c.url === 'http://127.0.0.1:45454/product.v1.ConversationService/UpdateConversation'), true);
  assert.equal(calls.some((c) => c.url.includes('DeleteConversation')), false);
  assert.equal(calls[0].headers['Connect-Protocol-Version'], '1');
  assert.equal(calls[0].headers['x-antigravity-csrf-token'], 'csrf-xyz');
  assert.deepEqual(calls[0].body, { conversationId: cid1, annotations: { archived: true } });

  // Snapshot updated removing archived cids
  const afterDigest = getMaintenanceDigest({ ...sb.baseOpts, now });
  assert.deepEqual(afterDigest.staleChats, []);
  assert.equal(afterDigest.actionableCount, 1); // 1 orphanWorktree (passive releaseRadar does not wake card)
});

test('overview-skills RPC routing and studio/cli.mjs maintain --refresh --dry-run --json', async (t) => {
  const sb = createSandbox(t);
  assert.deepEqual(
    [...MAINTENANCE_RPC_ACTIONS].sort(),
    [
      'archiveStaleConversations',
      'dismissMaintenanceItem',
      'getMaintenanceDigest',
      'recordMaintenanceArchiveReceipt',
      'refreshMaintenanceDigest',
      'removeOrphanWorktree',
      'snoozeMaintenanceDigest',
      'unarchiveConversations',
    ]
  );

  // Verify overview-skills routes maintenance RPCs cleanly
  const { handleProjectRpcRequest } = await import(
    pathToFileURL(path.join(REPO, 'core', 'daemon', 'overview-skills.mjs')).href
  );
  const rpcOut = await handleProjectRpcRequest(
    JSON.stringify({ reqId: 'req-m1', action: 'getMaintenanceDigest', payload: {} })
  );
  assert.equal(rpcOut?.reqId, 'req-m1');
  assert.equal(rpcOut?.result?.ok, true);

  // CLI: studio/cli.mjs maintain --dir <repo> --refresh --dry-run --json (hermetic via ANTI_CLAUDE_STATE_DIR)
  const cliRes = spawnSync(
    process.execPath,
    [CLI_PATH, 'maintain', '--dir', sb.repoRoot, '--refresh', '--dry-run', '--json'],
    {
      encoding: 'utf8',
      env: { ...process.env, ANTI_CLAUDE_STATE_DIR: sb.stateDir, ANTI_CLAUDE_ANTIGRAVITY_DIR: sb.antigravityDir },
    }
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.orphanWorktrees.length, 1);
  assert.equal(parsed.releaseRadar[0].unreleasedCount, 2);

  // CLI: --archive-merged defaults to dryRun unless --apply is passed
  const archDry = spawnSync(
    process.execPath,
    [CLI_PATH, 'maintain', '--dir', sb.repoRoot, '--archive-merged', '--json'],
    {
      encoding: 'utf8',
      env: { ...process.env, ANTI_CLAUDE_STATE_DIR: sb.stateDir, ANTI_CLAUDE_ANTIGRAVITY_DIR: sb.antigravityDir },
    }
  );
  assert.equal(archDry.status, 0, archDry.stderr);
  const archParsed = JSON.parse(archDry.stdout);
  assert.equal(archParsed.archive?.dryRun, true);
});

test('E2E-2 regressions: pinned/starred protection, scopeStaleToRepos, and dual anchors-data/plugin_data cron merge', async (t) => {
  const sb = createSandbox(t);
  const now = 1_760_500_000_000;
  const dayMs = 86_400_000;

  const cidPinnedPb = '55555555-5555-4555-8555-555555555501';
  const cidStarredObj = '55555555-5555-4555-8555-555555555502';
  const cidOtherRepo = '55555555-5555-4555-8555-555555555503';
  const cidTargetRepo = '55555555-5555-4555-8555-555555555504';
  const cidDualCron = '55555555-5555-4555-8555-555555555505';
  const cidDualRetired = '55555555-5555-4555-8555-555555555506';

  fs.writeFileSync(path.join(sb.annotationsDir, `${cidPinnedPb}.pbtxt`), 'title:"Pinned ref"  pinned:true\n', 'utf8');
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidPinnedPb}.json`),
    JSON.stringify({ repoRoot: sb.repoRoot, branch: 'feat/merged-chat', worktreePath: sb.wtCleanOrphan })
  );
  fs.writeFileSync(
    path.join(sb.convWtDir, `${cidTargetRepo}.json`),
    JSON.stringify({ repoRoot: sb.repoRoot, branch: 'feat/merged-chat', worktreePath: sb.wtCleanOrphan })
  );

  // Dual anchor dirs: native antigravityDir/plugin_data/maga-anchors + daemon stateDir/anchors-data
  const anchorsDataDir = path.join(sb.stateDir, 'anchors-data');
  const nativePluginDataDir = path.join(sb.antigravityDir, 'plugin_data', 'maga-anchors');
  fs.mkdirSync(anchorsDataDir, { recursive: true });
  fs.mkdirSync(nativePluginDataDir, { recursive: true });

  // Active cron recorded in native plugin_data/maga-anchors (with zombieCronDenyCount duplicated across both dirs -> max dedup!)
  fs.writeFileSync(
    path.join(nativePluginDataDir, `${cidDualCron}.json`),
    JSON.stringify({ knownCronTaskIds: { [`${cidDualCron}/task-1`]: { cron: true, daemon: false } }, zombieCronDenyCount: 4 })
  );
  fs.writeFileSync(
    path.join(anchorsDataDir, `${cidDualCron}.json`),
    JSON.stringify({ zombieCronDenyCount: 2 })
  );
  // Active cron in plugin_data/maga-anchors BUT retired by daemon in stateDir/anchors-data -> merged retired wins!
  fs.writeFileSync(
    path.join(nativePluginDataDir, `${cidDualRetired}.json`),
    JSON.stringify({ knownCronTaskIds: { [`${cidDualRetired}/task-1`]: { cron: true, daemon: false } } })
  );
  fs.writeFileSync(
    path.join(anchorsDataDir, `${cidDualRetired}.json`),
    JSON.stringify({ retiredParentSchedules: { toCid: cidTargetRepo, retiredAt: now - 5000 } })
  );

  const conversations = [
    { id: cidPinnedPb, title: 'Pinned merged', lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidStarredObj, title: 'Starred stale', starred: true, repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidOtherRepo, title: 'Unrelated repo stale', repoRoot: path.join(sb.root, 'other-repo'), lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidTargetRepo, title: 'Target repo merged', lastModifiedTime: new Date(now - 4 * dayMs).toISOString() },
    { id: cidDualCron, title: 'Dual dir active cron', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
    { id: cidDualRetired, title: 'Dual dir retired cron', repoRoot: sb.repoRoot, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
  ];

  const scoped = await runMaintenanceTick({
    ...sb.baseOpts,
    now,
    force: true,
    scopeStaleToRepos: true,
    conversations,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });
  const staleIds = scoped.staleChats.map((c) => c.cid).sort();
  assert.deepEqual(staleIds, [cidTargetRepo, cidDualRetired].sort());
  assert.equal(scoped.guardFriction.zombieCronDenies, 4, 'must deduplicate zombieCronDenyCount per cid across dirs using max');

  const skipRes = await archiveStaleConversations(
    { cids: [cidPinnedPb, cidStarredObj, cidDualCron], dryRun: true },
    { ...sb.baseOpts, conversations }
  );
  const reasons = Object.fromEntries(skipRes.skipped.map((s) => [s.cid, s.reason]));
  assert.equal(reasons[cidPinnedPb], 'pinned_or_starred');
  assert.equal(reasons[cidStarredObj], 'pinned_or_starred');
  assert.equal(reasons[cidDualCron], 'active_cron');
});

test('Opus P1/P2 fixes: deterministic actionableCount, watermark-filtered learnRadar, scoped --dir non-persistence, 72h merged idle gate & post-retirement cron', async (t) => {
  const sb = createSandbox(t);
  const now = 1_760_600_000_000;
  const dayMs = 86_400_000;
  const { recordLearnPackSession } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'daemon', 'learn-pack-service.mjs')).href
  );

  // 1. Create a second git repo B to verify `--dir` isolation & non-persistence
  const repoB = path.join(sb.root, 'repo-b');
  fs.mkdirSync(repoB, { recursive: true });
  runGitSync(repoB, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoB, 'README.md'), '# Repo B\n', 'utf8');
  runGitSync(repoB, ['add', '.']);
  runGitSync(repoB, ['commit', '-m', 'init B']);
  runGitSync(repoB, ['checkout', '-b', 'feat/b-merged']);
  fs.writeFileSync(path.join(repoB, 'b.txt'), 'b\n', 'utf8');
  runGitSync(repoB, ['add', 'b.txt']);
  runGitSync(repoB, ['commit', '-m', 'feat b']);
  runGitSync(repoB, ['checkout', 'main']);
  runGitSync(repoB, ['merge', '--no-ff', 'feat/b-merged', '-m', 'merge b']);

  const cidRepoAMerged = '66666666-6666-4666-8666-666666666601';
  const cidRepoBMerged = '66666666-6666-4666-8666-666666666602';
  const cidFreshMerged = '66666666-6666-4666-8666-666666666603';
  const cidPostRetCron = '66666666-6666-4666-8666-666666666604';

  fs.writeFileSync(path.join(sb.convWtDir, `${cidRepoAMerged}.json`), JSON.stringify({ worktreePath: sb.wtCleanOrphan, repoRoot: sb.repoRoot, branch: 'feat/merged-chat' }));
  fs.writeFileSync(path.join(sb.convWtDir, `${cidRepoBMerged}.json`), JSON.stringify({ worktreePath: path.join(sb.root, 'wt-b1'), repoRoot: repoB, branch: 'feat/b-merged' }));
  fs.writeFileSync(path.join(sb.convWtDir, `${cidFreshMerged}.json`), JSON.stringify({ worktreePath: path.join(sb.root, 'wt-b2'), repoRoot: repoB, branch: 'feat/b-merged' }));

  // Post-retirement newly created cron (createdAt > retiredAt + 500) must still protect the chat
  const anchorsDir = path.join(sb.stateDir, 'anchors-data');
  fs.mkdirSync(anchorsDir, { recursive: true });
  fs.writeFileSync(
    path.join(anchorsDir, `${cidPostRetCron}.json`),
    JSON.stringify({
      retiredParentSchedules: { toCid: cidRepoBMerged, retiredAt: now - 10_000 },
      knownCronTaskIds: { [`${cidPostRetCron}/task-9`]: { cron: true, daemon: false, createdAt: now - 2000, recordedAt: now - 2000 } },
    })
  );

  const conversations = [
    { id: cidRepoAMerged, title: 'Repo A merged', lastModifiedTime: new Date(now - 4 * dayMs).toISOString() },
    { id: cidRepoBMerged, title: 'Repo B merged', lastModifiedTime: new Date(now - 4 * dayMs).toISOString() },
    { id: cidFreshMerged, title: 'Fresh merged 48h ago', lastModifiedTime: new Date(now - 48 * 3600_000).toISOString() },
    { id: cidPostRetCron, title: 'Post-ret cron stale', repoRoot: repoB, lastModifiedTime: new Date(now - 20 * dayMs).toISOString() },
  ];

  // Global tick across [repoRoot, repoB] writes global snapshot
  const globalDigest = await runMaintenanceTick({
    ...sb.baseOpts,
    authorizedDirs: [sb.repoRoot, repoB],
    now,
    force: true,
    conversations,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });
  const globalSnapBefore = fs.readFileSync(path.join(sb.stateDir, 'evolution', 'maintenance-snapshot.json'), 'utf8');
  assert.equal(globalDigest.staleChats.some((c) => c.cid === cidRepoAMerged), true);
  assert.equal(globalDigest.staleChats.some((c) => c.cid === cidRepoBMerged), true);
  assert.equal(globalDigest.staleChats.some((c) => c.cid === cidFreshMerged), false, 'merged chat idle <72h must NOT be flagged');
  assert.equal(globalDigest.staleChats.some((c) => c.cid === cidPostRetCron), false, 'post-retirement cron must remain protected');

  // Scoped tick for repoB ONLY must NOT overwrite global maintenance-snapshot.json!
  const scopedB = await runMaintenanceTick({
    ...sb.baseOpts,
    authorizedDirs: [repoB],
    scopeStaleToRepos: true,
    now: now + 60_000,
    force: true,
    conversations,
    execGhImpl: async () => ({ ok: false, code: 1, stdout: '' }),
  });
  assert.deepEqual(scopedB.staleChats.map((c) => c.cid), [cidRepoBMerged]);
  const globalSnapAfter = fs.readFileSync(path.join(sb.stateDir, 'evolution', 'maintenance-snapshot.json'), 'utf8');
  assert.equal(globalSnapAfter, globalSnapBefore, 'scoped tick must NEVER overwrite global snapshot');

  // Scoped archiveStaleConversations rejects out-of-scope repoA chat and active_window excludeCids
  const scopedArch = await archiveStaleConversations(
    { cids: [cidRepoAMerged, cidRepoBMerged], excludeCids: [cidRepoBMerged], dryRun: true },
    { ...sb.baseOpts, authorizedDirs: [repoB], scopeStaleToRepos: true, conversations }
  );
  const archSkipMap = Object.fromEntries(scopedArch.skipped.map((s) => [s.cid, s.reason]));
  assert.equal(archSkipMap[cidRepoAMerged], 'out_of_scope');
  assert.equal(archSkipMap[cidRepoBMerged], 'active_window');
  assert.deepEqual(scopedArch.candidates, []);

  // computeActionableCount excludes regex correctionPairCount & passive releaseRadar/guardFriction (deterministic only!)
  assert.equal(
    computeActionableCount({
      staleChats: [{ cid: 'c1' }],
      orphanWorktrees: [{ worktreePath: '/wt' }],
      ruleHealth: [{ fingerprint: 'rot:1' }],
      learnRadar: [{ correctionPairCount: 9, structuralRotCount: 1 }],
    }),
    3
  );
  assert.equal(
    computeActionableCount({
      staleChats: [],
      orphanWorktrees: [],
      learnRadar: [{ correctionPairCount: 5, structuralRotCount: 0 }],
    }),
    0
  );

  // Regex correctionPairCount stays in learnRadar (watermark-filtered) but NEVER inflates actionableCount
  const cidLearn = '66666666-6666-4666-8666-666666666605';
  const learnHarvestMock = {
    scanRuleStructuralRot: async () => [],
    extractCorrectionOutcomePairs: async (cid) => ({
      exists: true,
      pairs: cid === cidLearn ? [{ cid: cidLearn, ts: now - 3600_000, userCorrection: 'wrong file' }] : [],
    }),
  };
  const quietBeforeWm = await runMaintenanceTick({
    ...sb.baseOpts,
    authorizedDirs: [repoB],
    scopeStaleToRepos: true,
    now,
    force: true,
    conversations: [{ id: cidLearn, title: 'Recent chat', repoRoot: repoB, lastModifiedTime: new Date(now - 1000).toISOString() }],
    learnHarvestImpl: learnHarvestMock,
    execGhImpl: async () => ({ ok: true, code: 0, stdout: JSON.stringify([{ number: 7, title: 'Open PR', url: '', updatedAt: '' }]) }),
  });
  assert.equal(quietBeforeWm.learnRadar[0].correctionPairCount, 1);
  assert.equal(quietBeforeWm.actionableCount, 0, 'regex correctionPairCount & passive openPrs must NOT wake actionableCount');

  // Advance learn-pack watermark past pair.ts -> correctionPairCount drops to 0 as well
  recordLearnPackSession(
    { dirPath: repoB, cid: '66666666-6666-4666-8666-666666666699', packId: 'lp-1', watermarkMs: now },
    { stateDir: sb.stateDir, now }
  );
  const quietAfterWm = await runMaintenanceTick({
    ...sb.baseOpts,
    authorizedDirs: [repoB],
    scopeStaleToRepos: true,
    now: now + 1000,
    force: true,
    conversations: [{ id: cidLearn, title: 'Recent chat', repoRoot: repoB, lastModifiedTime: new Date(now - 1000).toISOString() }],
    learnHarvestImpl: learnHarvestMock,
    execGhImpl: async () => ({ ok: true, code: 0, stdout: JSON.stringify([{ number: 7, title: 'Open PR', url: '', updatedAt: '' }]) }),
  });
  assert.equal(quietAfterWm.learnRadar[0].correctionPairCount, 0);
  assert.equal(quietAfterWm.actionableCount, 0, 'card stays completely silent when zero deterministic items exist');
});

test('overview-digest renderer batch archive: active chat exclusion, all-fail copy & immediate local dedup', async () => {
  const { JSDOM } = await import('jsdom');
  const { CARD_ID, createOverviewDigestRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'overview-digest.mjs')).href
  );

  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div data-testid="overview-panel">
        <div id="ag-claude-ov-sections">
          <section id="agy-ov-usage-card"></section>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/host-route-cid' }
  );
  const keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });

  const prefs = { get: () => ({ maintenanceDigestEnabled: true }), subscribe: () => () => {} };

  try {
    const doc = dom.window.document;

    // 1. All renderer archive calls fail -> show clear failure copy instead of misleading "Archived 0 chats", & skip activeCid
    let digestState = {
      ok: true,
      enabled: true,
      snoozed: false,
      actionableCount: 3,
      staleChats: [
        { cid: 'cid-active', title: 'Currently open', reason: 'merged' },
        { cid: 'cid-fail-1', title: 'Fail one', reason: 'stale' },
      ],
      orphanWorktrees: [{ repoRoot: '/repo', worktreePath: '/wt', branch: 'feat/x' }],
      releaseRadar: [],
      guardFriction: { zombieCronDenies: 0, recentBursts: [] },
      learnRadar: [],
    };
    const bridgeArchived = [];
    const seenExcludeCids = [];
    let archiveBridgeResult = false;
    dom.window.__agClaudeUxBridge = {
      getActiveConversationId: () => 'cid-active',
      archiveConversation: async (cid) => {
        bridgeArchived.push(cid);
        return archiveBridgeResult;
      },
    };
    dom.window.__agProjectCall = async (act, payload) => {
      if (act === 'maintenance.digest.get' || act === 'getMaintenanceDigest') return digestState;
      if ((act === 'maintenance.conversations.archive' || act === 'archiveStaleConversations') && payload?.dryRun === true) {
        seenExcludeCids.push(payload.excludeCids);
        // Intentionally leak cid-active in dryRun candidates to verify renderer-side guard too
        return { ok: true, dryRun: true, candidates: ['cid-active', 'cid-fail-1'], archived: [], skipped: [] };
      }
      if (act === 'maintenance.conversations.archive' || act === 'archiveStaleConversations') return { ok: false, reason: 'needs_window' };
      if (act === 'maintenance.digest.refresh' || act === 'refreshMaintenanceDigest') return { ok: false };
      return { ok: false };
    };

    const rt = createOverviewDigestRuntime({ studioPrefs: prefs });
    rt.sync();
    await new Promise((r) => setTimeout(r, 20));
    const card = doc.getElementById(CARD_ID);
    assert.ok(card);

    card.querySelector('[data-agy-digest-action="archive"]').click();
    await new Promise((r) => setTimeout(r, 25));

    assert.deepEqual(seenExcludeCids, [['cid-active']]);
    assert.deepEqual(bridgeArchived, ['cid-fail-1'], 'active chat skipped on renderer side too');
    const failStatus = card.querySelector('.agy-digest-status')?.textContent || '';
    assert.equal(failStatus, 'Archive failed — retry in main window');
    assert.doesNotMatch(failStatus, /Archived 0/);
    assert.ok(card.querySelector('[data-agy-digest-action="archive"]'), 'failed chats preserved for retry');

    // Verify Chinese all-fail copy
    doc.documentElement.setAttribute('data-ag-ux-lang', 'zh-CN');
    rt.sync();
    card.querySelector('[data-agy-digest-action="archive"]').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(card.querySelector('.agy-digest-status')?.textContent, '归档未生效，请打开主窗口重试');

    // 2. Partial success + stale getMaintenanceDigest fallback -> archived cid pruned locally immediately (no re-archive on second click)
    rt.dispose();
    doc.documentElement.setAttribute('data-ag-ux-lang', 'en');
    bridgeArchived.length = 0;
    digestState = {
      ...digestState,
      actionableCount: 3,
      staleChats: [
        { cid: 'cid-active', title: 'Currently open', reason: 'merged' },
        { cid: 'cid-ok-1', title: 'Archived ok', reason: 'merged' },
        { cid: 'cid-fail-2', title: 'Still pending', reason: 'stale' },
      ],
    };
    dom.window.__agProjectCall = async (act, payload) => {
      if (act === 'maintenance.digest.get' || act === 'getMaintenanceDigest') return digestState;
      if ((act === 'maintenance.conversations.archive' || act === 'archiveStaleConversations') && payload?.dryRun === true) {
        return { ok: true, dryRun: true, candidates: payload.cids, archived: [], skipped: [] };
      }
      if (act === 'maintenance.conversations.archive' || act === 'archiveStaleConversations') return { ok: false, reason: 'needs_window' };
      if (act === 'maintenance.digest.refresh' || act === 'refreshMaintenanceDigest') return { ok: false };
      return { ok: false };
    };
    dom.window.__agClaudeUxBridge.archiveConversation = async (cid) => {
      bridgeArchived.push(cid);
      return cid === 'cid-ok-1';
    };

    const rt2 = createOverviewDigestRuntime({ studioPrefs: prefs });
    rt2.sync();
    await new Promise((r) => setTimeout(r, 20));
    const card2 = doc.getElementById(CARD_ID);
    card2.querySelector('[data-agy-digest-action="archive"]').click();
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(bridgeArchived, ['cid-ok-1', 'cid-fail-2']);
    assert.equal(card2.querySelector('.agy-digest-status')?.textContent, 'Archived 1 chats');
    assert.equal(card2.querySelector('.agy-digest-count')?.textContent, '2');

    // Second click must NOT re-attempt cid-ok-1 even though getMaintenanceDigest returned stale digestState
    bridgeArchived.length = 0;
    card2.querySelector('[data-agy-digest-action="archive"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(bridgeArchived, ['cid-fail-2']);

    rt.dispose();
    rt2.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});
