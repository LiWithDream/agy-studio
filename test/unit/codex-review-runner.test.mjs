import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeTempDir } from '../helpers/tmp.mjs';
import {
  MAX_DAEMON_REVIEW_ENTRIES, REVIEW_OUTPUT_SCHEMA, buildQuickReviewPrompt, collectCompactDiff,
  parseReviewResult, readDaemonReviewResults, saveDaemonReviewResult,
} from '../../core/shared/codex-review-core.mjs';
import { createCodexReviewRunner } from '../../core/daemon/services/codex-review-runner.mjs';
import { parseTranscriptEvidence } from '../../core/daemon/services/receipt-transcript.mjs';
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { getTopbarVerifyLandStatus, resetVerifyLandCache } from '../../core/daemon/services/verify-land-service.mjs';
import { resolveAutonomyPillViewModel } from '../../desktop/modules/autonomy/viewmodel.mjs';

function makeFakeGitDir(t) {
  const dir = makeTempDir('agy-codex-rev-repo-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const x = 1;\n');
  return dir;
}

function makeFakeCodexJobs() {
  const jobs = new Map();
  const interrupts = new Map();
  return {
    registerLocalJob(snap, onInterrupt) {
      const key = `${snap.instanceId}:${snap.jobId}`;
      jobs.set(key, { ...snap });
      if (typeof onInterrupt === 'function') interrupts.set(key, onInterrupt);
      return snap;
    },
    updateLocalJob(jobId, patch, instanceId = 'daemon-local') {
      const key = `${instanceId}:${jobId}`;
      const prev = jobs.get(key);
      if (!prev) return null;
      const next = { ...prev, ...patch };
      jobs.set(key, next);
      return next;
    },
    finishLocalJob(jobId, patch, instanceId = 'daemon-local') {
      const key = `${instanceId}:${jobId}`;
      interrupts.delete(key);
      const prev = jobs.get(key);
      if (!prev) return null;
      const next = { ...prev, ...patch };
      jobs.set(key, next);
      return next;
    },
    async interrupt(instanceId, jobId, reason = 'user_interrupt') {
      const key = `${instanceId}:${jobId}`;
      const fn = interrupts.get(key);
      if (!fn) return { ok: false };
      interrupts.delete(key);
      await fn(reason);
      return { ok: true };
    },
    get(instanceId, jobId) { return jobs.get(`${instanceId}:${jobId}`) || null; },
  };
}

test('codex-review-core: diff redaction, 25KB truncation, schema parsing & LRU persistence', (t) => {
  const stateDir = makeTempDir('agy-rev-core-state-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const fakeOpenAiKey = ['sk', 'proj', 'FAKE1234567890abcdef123456'].join('-');
  const fakeBearer = ['Bearer', 'FAKE_TOKEN_ABCDEF123456'].join(' ');
  const fakeEnvSecret = ['API_KEY', 'supersecretval'].join('=');
  const fakeDiff = `+const key = "${fakeOpenAiKey}";\n+const auth = "${fakeBearer}";\n+${fakeEnvSecret}\n${'a'.repeat(30_000)}`;
  const diffRes = collectCompactDiff('/tmp/repo', 'HEAD', { execFileSyncFn: () => fakeDiff });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.truncated, true);
  assert.ok(diffRes.bytes <= 25 * 1024);
  assert.equal(diffRes.diffText.includes('sk-proj-'), false);
  assert.equal(diffRes.diffText.includes('FAKE_TOKEN_ABCDEF'), false);
  assert.equal(diffRes.diffText.includes('supersecretval'), false);

  const prompt = buildQuickReviewPrompt({ cwd: '/tmp/repo', diffText: '+const a = 1;', baseRef: 'HEAD', branch: 'feat/x' });
  assert.match(prompt, /read-only/i);
  assert.match(prompt, /<diff>/);
  assert.deepEqual(REVIEW_OUTPUT_SCHEMA.required, ['verdict', 'summary', 'findings', 'commands_run']);

  const parsed = parseReviewResult('```json\n{"verdict":"revise","summary":"Found bug","findings":[{"severity":"P2","line_range":"a.js:1","title":"Minor","failure_scenario":"s","minimal_fix":"f"},{"severity":"P0","line_range":"a.js:9","title":"Crash","failure_scenario":"boom","minimal_fix":"guard"}],"commands_run":["git diff"]}\n```');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.result.verdict, 'REVISE');
  assert.equal(parsed.result.findings[0].severity, 'P0');
  assert.equal(parsed.result.findings[1].severity, 'P2');
  assert.equal(parseReviewResult('{"verdict":"BOGUS"}').ok, false);

  for (let i = 0; i < MAX_DAEMON_REVIEW_ENTRIES + 5; i += 1) {
    saveDaemonReviewResult(stateDir, { cid: `cid-${i}`, verdict: 'APPROVE', summary: `s-${i}`, updatedAt: 1000 + i });
  }
  const loaded = readDaemonReviewResults(stateDir);
  assert.equal(Object.keys(loaded.entries).length, MAX_DAEMON_REVIEW_ENTRIES);
  assert.equal(loaded.entries['cid-0'], undefined);
  assert.equal(loaded.entries[`cid-${MAX_DAEMON_REVIEW_ENTRIES + 4}`]?.verdict, 'APPROVE');
});

test('codex-review-runner: dedup, local job registration/interrupt, appPool mock & fallback CLI', async (t) => {
  const repoDir = makeFakeGitDir(t);
  const stateDir = makeTempDir('agy-rev-runner-state-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const codexJobs = makeFakeCodexJobs();
  const fakeGitSync = (_bin, args) => {
    if (args.includes('rev-parse') && args.includes('HEAD')) return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n';
    if (args.includes('--abbrev-ref')) return 'feat/review\n';
    return 'diff --git a/app.mjs b/app.mjs\n+export const x = 2;\n';
  };

  let releaseTurn;
  const turnGate = new Promise((r) => { releaseTurn = r; });
  let interruptCalled = 0;

  const runner = createCodexReviewRunner({
    stateDir,
    codexJobs,
    authorizedDirs: [repoDir],
    execFileSyncFn: fakeGitSync,
    readCodexConfigFn: () => ({ exists: true, config: { model: 'gpt-6.2-sol' } }),
    appPoolFactory: () => ({
      acquire: async () => ({
        worker: {
          runTurn: async (_spec, cbs) => {
            cbs.onTurnActive?.({
              threadId: 'thr-1', turnId: 'turn-1',
              interrupt: async () => { interruptCalled += 1; releaseTurn('interrupted'); },
            });
            const outcome = await turnGate;
            if (outcome === 'interrupted') return { ok: false, interrupted: true, finalText: '' };
            return {
              ok: true,
              finalText: JSON.stringify({
                verdict: 'REVISE',
                summary: 'Null check missing',
                findings: [{ severity: 'P1', line_range: 'app.mjs:1', title: 'Guard null', failure_scenario: 'Throws', minimal_fix: 'Add null check' }],
                commands_run: ['git diff'],
              }),
            };
          },
        },
        release: () => {},
      }),
      closeAll: async () => {},
    }),
  });
  t.after(() => runner.dispose());

  assert.equal((await runner.startReview({ cid: 'bad cid!', cwd: repoDir })).ok, false);
  assert.equal((await runner.startReview({ cid: 'conv-1', cwd: stateDir })).error, 'not_git_repo');

  // Unregistered git dir is rejected by default
  const unregRunner = createCodexReviewRunner({ stateDir, codexJobs, authorizedDirs: [], authorizedWorktreeRoots: [], execFileSyncFn: fakeGitSync });
  assert.equal((await unregRunner.startReview({ cid: 'conv-unreg', cwd: repoDir })).error, 'unregistered_project_dir');

  const first = await runner.startReview({ cid: 'conv-1', cwd: repoDir });
  assert.equal(first.ok, true);
  assert.equal(first.started, true);
  assert.equal(codexJobs.get('daemon-review', first.jobId)?.status, 'running');

  const dup = await runner.startReview({ cid: 'conv-1', cwd: repoDir });
  assert.equal(dup.ok, true);
  assert.equal(dup.alreadyRunning, true);
  assert.equal(dup.jobId, first.jobId);

  releaseTurn('complete');
  await runner._activePromise('conv-1');

  const latest = runner.getLatestReview({ cid: 'conv-1' });
  assert.equal(latest.ok, true);
  assert.equal(latest.running, false);
  assert.equal(latest.review?.verdict, 'REVISE');
  assert.equal(latest.review?.findings?.length, 1);
  assert.equal(codexJobs.get('daemon-review', first.jobId)?.status, 'completed');

  // Interrupt path
  let holdResolve;
  const holdPromise = new Promise((r) => { holdResolve = r; });
  const runner2 = createCodexReviewRunner({
    stateDir,
    codexJobs,
    authorizedDirs: [repoDir],
    execFileSyncFn: fakeGitSync,
    readCodexConfigFn: () => ({ exists: false, config: {} }),
    appPoolFactory: () => ({
      acquire: async () => ({
        worker: {
          runTurn: async (_spec, cbs) => {
            cbs.onTurnActive?.({
              threadId: 'thr-2', turnId: 'turn-2',
              interrupt: async () => { interruptCalled += 1; holdResolve(); },
            });
            await holdPromise;
            return { ok: false, interrupted: true, finalText: '' };
          },
        },
        release: () => {},
      }),
      closeAll: async () => {},
    }),
  });
  t.after(() => runner2.dispose());

  const r2 = await runner2.startReview({ cid: 'conv-2', cwd: repoDir });
  await new Promise((r) => setTimeout(r, 20));
  const intRes = await codexJobs.interrupt('daemon-review', r2.jobId, 'user_interrupt');
  assert.equal(intRes.ok, true);
  await runner2._activePromise('conv-2');
  assert.ok(interruptCalled >= 1);
  assert.equal(codexJobs.get('daemon-review', r2.jobId)?.status, 'interrupted');

  // Fallback CLI when appPool rejects preSubmission
  const fallbackRunner = createCodexReviewRunner({
    stateDir,
    codexJobs,
    authorizedDirs: [repoDir],
    execFileSyncFn: fakeGitSync,
    readCodexConfigFn: () => ({ exists: false, config: {} }),
    appPoolFactory: () => ({
      acquire: async () => { throw Object.assign(new Error('incompatible'), { preSubmission: true, code: 'app_server_incompatible' }); },
      closeAll: async () => {},
    }),
    spawnFn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = {
        end: () => {
          setImmediate(() => {
            child.stdout.emit('data', JSON.stringify({ verdict: 'APPROVE', summary: 'Looks clean', findings: [], commands_run: [] }));
            child.emit('close', 0);
          });
        },
      };
      return child;
    },
  });
  t.after(() => fallbackRunner.dispose());

  const fb = await fallbackRunner.startReview({ cid: 'conv-3', cwd: repoDir });
  await fallbackRunner._activePromise('conv-3');
  assert.equal(fallbackRunner.getLatestReview({ cid: 'conv-3' }).review?.verdict, 'APPROVE');
  assert.equal(codexJobs.get('daemon-review', fb.jobId)?.engine, 'fallback_exec');

  // P1-2 & P1-4: merge-base diff + fail-closed on diff error + drift during review marks staleAfterEdit
  let diffVersion = 1;
  let capturedPrompt = '';
  const mergeBaseSha = 'cccccccccccccccccccccccccccccccccccccccc';
  let clockMs = 1_700_000_000_000;
  const driftRunner = createCodexReviewRunner({
    stateDir,
    codexJobs,
    authorizedDirs: [repoDir],
    nowFn: () => clockMs,
    execFileSyncFn: (_bin, args) => {
      if (args.includes('merge-base')) return `${mergeBaseSha}\n`;
      if (args.includes('--abbrev-ref')) return 'feat/committed-work\n';
      if (args.includes('rev-parse')) return 'dddddddddddddddddddddddddddddddddddddddd\n';
      if (args.includes('status')) return '';
      if (args.includes('diff')) return diffVersion === 1 ? 'diff --git a/a.mjs b/a.mjs\n+const v = 1;\n' : 'diff --git a/a.mjs b/a.mjs\n+const v = 2;\n';
      return '';
    },
    readCodexConfigFn: () => ({ exists: false, config: {} }),
    appPoolFactory: () => ({
      acquire: async () => ({
        worker: {
          runTurn: async (spec) => {
            capturedPrompt = spec.prompt;
            diffVersion = 2;
            clockMs += 5000;
            return { ok: true, finalText: JSON.stringify({ verdict: 'APPROVE', summary: 'ok', findings: [], commands_run: [] }) };
          },
        },
        release: () => {},
      }),
      closeAll: async () => {},
    }),
  });
  t.after(() => driftRunner.dispose());
  const dStart = await driftRunner.startReview({ cid: 'conv-drift', cwd: repoDir });
  assert.equal(dStart.ok, true);
  await driftRunner._activePromise('conv-drift');
  assert.match(capturedPrompt, new RegExp(mergeBaseSha));
  const dLatest = driftRunner.getLatestReview({ cid: 'conv-drift' });
  assert.equal(dLatest.review?.staleAfterEdit, true);
  assert.equal(dLatest.review?.reviewedAt, 1_700_000_000_000);

  // Untracked file content change during review marks persisted result staleAfterEdit: true
  const untrackedFile = path.join(repoDir, 'new-untracked.mjs');
  fs.writeFileSync(untrackedFile, 'export const v = 1;\n');
  let sawPorcelainAll = false;
  const untrackedRunner = createCodexReviewRunner({
    stateDir,
    codexJobs,
    authorizedDirs: [repoDir],
    execFileSyncFn: (_bin, args) => {
      if (args.includes('--abbrev-ref')) return 'release-x\n';
      if (args.includes('rev-parse')) return 'ffffffffffffffffffffffffffffffffffffffff\n';
      if (args.includes('status')) {
        if (args.includes('--porcelain=v1') && args.includes('-z') && args.includes('--untracked-files=all')) sawPorcelainAll = true;
        return '?? new-untracked.mjs\0';
      }
      if (args.includes('diff')) return '';
      return '';
    },
    readCodexConfigFn: () => ({ exists: false, config: {} }),
    appPoolFactory: () => ({
      acquire: async () => ({
        worker: {
          runTurn: async () => {
            fs.writeFileSync(untrackedFile, 'export const v = 2;\n');
            return { ok: true, finalText: JSON.stringify({ verdict: 'APPROVE', summary: 'ok', findings: [], commands_run: [] }) };
          },
        },
        release: () => {},
      }),
      closeAll: async () => {},
    }),
  });
  t.after(() => untrackedRunner.dispose());
  assert.equal((await untrackedRunner.startReview({ cid: 'conv-untracked', cwd: repoDir, baseBranch: 'release-base' })).ok, true);
  await untrackedRunner._activePromise('conv-untracked');
  assert.equal(sawPorcelainAll, true);
  assert.equal(readDaemonReviewResults(stateDir).entries['conv-untracked']?.staleAfterEdit, true);

  const failDiffRunner = createCodexReviewRunner({
    stateDir,
    codexJobs,
    authorizedDirs: [repoDir],
    execFileSyncFn: (_bin, args) => {
      if (args.includes('diff')) throw new Error('fatal: bad revision');
      return '';
    },
  });
  const failDiffRes = await failDiffRunner.startReview({ cid: 'conv-faildiff', cwd: repoDir });
  assert.equal(failDiffRes.ok, false);
});

test('receipt-transcript, verify-land-service reviewReady & autonomy viewmodel review states', async (t) => {
  const repoDir = makeFakeGitDir(t);
  const stateDir = makeTempDir('agy-rev-vl-state-');
  const brainDir = makeTempDir('agy-rev-vl-brain-');
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  });
  resetVerifyLandCache();

  const headSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const cid = '11111111-2222-4333-8444-555555555555';
  const { full: transcriptFile } = transcriptPaths(cid, { brainDir });
  fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
  const nowIso = new Date().toISOString();
  const transcriptLines = [
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: nowIso, tool_calls: [{ id: 'c1', name: 'run_command', args: { CommandLine: 'npm test', Cwd: repoDir } }] }),
    JSON.stringify({ type: 'GENERIC', source: 'MODEL', step_index: 2, tool_call_id: 'c1', created_at: nowIso, content: `Created At: ${nowIso}\nCompleted At: ${nowIso}\nCommand exited with code 0.` }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, created_at: nowIso, tool_calls: [{ id: 'c2', name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: repoDir, model: 'gpt-6.2-sol' } }] }),
  ];
  fs.writeFileSync(transcriptFile, `${transcriptLines.join('\n')}\n`);

  const tr = parseTranscriptEvidence(cid, { brainDir, worktreePath: repoDir, repoRoot: repoDir });
  assert.equal(tr.codexReviews.length, 1);
  assert.equal(tr.swarmReviews.length, 1);

  const mockExecGit = async (_cwd, args) => {
    const joined = args.join(' ');
    if (joined.includes('rev-parse --verify HEAD') || joined.includes('rev-parse HEAD')) return { ok: true, stdout: `${headSha}\n`, stderr: '' };
    if (joined.includes('show -s --format=%ct')) return { ok: true, stdout: `${Math.floor(Date.now() / 1000)}\n`, stderr: '' };
    if (joined.includes('status --porcelain')) return { ok: true, stdout: ' M app.mjs\0', stderr: '' };
    if (joined.includes('diff HEAD --numstat')) return { ok: true, stdout: '2\t1\tapp.mjs\0', stderr: '' };
    if (joined.includes('diff --unified=1')) return { ok: true, stdout: '', stderr: '' };
    return { ok: false, stdout: '', stderr: '' };
  };

  const st1 = await getTopbarVerifyLandStatus(
    { cid, dirPath: repoDir, force: true },
    { allowUnregistered: true, stateDir, brainDir, checkDiskMtime: false, execGit: mockExecGit }
  );
  assert.equal(st1.ok, true);
  assert.equal(st1.verificationState, 'passed');
  assert.equal(st1.reviewReady, true);

  saveDaemonReviewResult(stateDir, {
    cid, headSha, cwd: repoDir, verdict: 'REVISE', summary: 'Fix edge case',
    findings: [{ severity: 'P1', line_range: 'app.mjs:1', title: 'Edge case', failure_scenario: 's', minimal_fix: 'guard' }],
    reviewedAt: Date.now() + 5000, updatedAt: Date.now() + 5000,
  });
  const st2 = await getTopbarVerifyLandStatus(
    { cid, dirPath: repoDir, force: true },
    { allowUnregistered: true, stateDir, brainDir, checkDiskMtime: false, execGit: mockExecGit }
  );
  assert.equal(st2.reviewVerdict, 'REVISE');
  assert.equal(st2.reviewStatus, 'revised');
  assert.equal(st2.reviewFindings.length, 1);
  assert.equal(st2.reviewReady, true);

  saveDaemonReviewResult(stateDir, {
    cid, headSha, cwd: repoDir, verdict: 'APPROVE', summary: 'Clean', findings: [],
    reviewedAt: Date.now() + 6000, updatedAt: Date.now() + 6000,
  });
  const st3 = await getTopbarVerifyLandStatus(
    { cid, dirPath: repoDir, force: true },
    { allowUnregistered: true, stateDir, brainDir, checkDiskMtime: false, execGit: mockExecGit }
  );
  assert.equal(st3.reviewStatus, 'approved');
  assert.equal(st3.reviewReady, false);

  // P1-3: Stale APPROVE (after HEAD moved) re-enables reviewReady
  const newHeadSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const st4 = await getTopbarVerifyLandStatus(
    { cid, dirPath: repoDir, force: true },
    {
      allowUnregistered: true, stateDir, brainDir, checkDiskMtime: false,
      execGit: async (cwd, args) => {
        const joined = args.join(' ');
        if (joined.includes('rev-parse --verify HEAD') || joined.includes('rev-parse HEAD')) return { ok: true, stdout: `${newHeadSha}\n`, stderr: '' };
        return mockExecGit(cwd, args);
      },
    }
  );
  assert.equal(st4.reviewStatus, 'approved');
  assert.equal(st4.reviewStaleAfterEdit, true);
  assert.equal(st4.reviewReady, true);

  const vmResult = resolveAutonomyPillViewModel({
    cid, isZh: true,
    verifyLand: { reviewVerdict: 'REVISE', reviewSummary: 'Fix', reviewFindings: [{ severity: 'P1', title: 'Bug' }], reviewReady: true },
  });
  assert.equal(vmResult.state, 'review_result');
  assert.equal(vmResult.label, 'Review 发现 1 项');
  assert.equal(vmResult.dismissTarget, 'review');

  const vmReady = resolveAutonomyPillViewModel({
    cid, isZh: true,
    verifyLand: { reviewVerdict: '', reviewReady: true, reviewRunning: false },
  });
  assert.equal(vmReady.state, 'review_ready');
  assert.equal(vmReady.label, '测试已过 · Review');
  assert.equal(vmReady.tone, 'ready');
});
