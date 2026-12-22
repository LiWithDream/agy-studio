import { test } from 'node:test';
import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createLinkedWorktreeRepo as fixtureWorktree, git as fixtureGit } from '../helpers/git.mjs';

function makeFakeChild(pid = 62800) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}
import { makeTempDir } from '../helpers/tmp.mjs';
import { handleToolCall } from '../../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs';
import { buildCodexReviewPrompt, collectCompactDiff } from '../../studio/plugin/maga-codex/mcp/lib/codex-review-modes.mjs';
import { VALID_EFFORTS, runCodexReview, sanitizeEffortToken } from '../../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs';
import { isForbiddenExecCommand, runCodexExec } from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';

const gitEnv = {
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2));
const outputFile = (args) => { const i = args.indexOf('-o'); return i >= 0 ? args[i + 1] : ''; };

function makeSandbox(t, prefix) {
  const root = makeTempDir(prefix);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home'), codexHome = join(homeDir, '.codex');
  const stateDir = join(root, 'state'), locksDir = join(stateDir, 'leases');
  const repoDir = join(homeDir, 'Developer', 'repo-a');
  for (const d of [codexHome, stateDir, locksDir, join(repoDir, 'src')]) fs.mkdirSync(d, { recursive: true });
  writeJson(join(stateDir, 'studio-prefs.json'), { codexPluginEnabled: true, codexExecEnabled: true });
  fs.writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n');
  fs.writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok' } }));
  const baseOpts = {
    homeDir, codexHome, stateDir, locksDir, codexBin: process.execPath,
    preferAppServer: false, disableIpc: true, env: { HOME: homeDir, CODEX_HOME: codexHome },
  };
  return { root, homeDir, codexHome, stateDir, repoDir, baseOpts };
}

function makeFakeExecSpawn(threadId) {
  return (_bin, args) => {
    const outFile = outputFile(args), child = makeFakeChild(62810);
    setImmediate(() => {
      if (threadId) child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n`);
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 50 } })}\n`);
      if (outFile) writeJson(outFile, { status: 'DONE', summary: 'Done', files_modified: [], commands_run: [], verification: 'ok', checks: [{ id: 'AC1', status: 'PASS', evidence: 'fixture assertion passed' }], risks_or_notes: [] });
      child.stdout.end(); child.emit('close', 0, null);
    });
    return child;
  };
}

test('codex_review: effort enum sync, prompt discipline, compact diff injection & mid-review drift HOLD', async (t) => {
  deepEqual([...VALID_EFFORTS], ['low', 'medium', 'high', 'xhigh', 'max']);
  equal(sanitizeEffortToken('minimal'), 'low');
  equal(sanitizeEffortToken('max'), 'max');

  const sb = makeSandbox(t, 'codex-rev-diff-');
  fs.writeFileSync(join(sb.repoDir, 'src', 'index.mjs'), 'export const a = 1;\n');
  fixtureGit(sb.repoDir, ['init', '-b', 'main'], { env: gitEnv });
  fixtureGit(sb.repoDir, ['add', 'src/index.mjs'], { env: gitEnv });
  fixtureGit(sb.repoDir, ['commit', '-m', 'init'], { env: gitEnv });
  const fakeTok = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
  fs.writeFileSync(join(sb.repoDir, '.env'), `API_KEY=${['sk', 'fake', '1234567890abcdef'].join('-')}\n`);
  fs.writeFileSync(join(sb.repoDir, 'src', 'index.mjs'), `export const a = 2;\nexport const tok = "${fakeTok}";\n`);
  fs.writeFileSync(join(sb.repoDir, 'src', 'new-file.mjs'), 'export const n = 1;\n');

  const badRef = await handleToolCall('codex_review', { cwd: sb.repoDir, prompt: 'Check', diff_base: '--exec=evil' }, sb.baseOpts);
  equal(badRef.isError, true);
  equal(JSON.parse(badRef.content[0].text).code, 'invalid_diff_base');

  const compact = collectCompactDiff(sb.repoDir, 'HEAD', []);
  match(compact, /export const a = 2;/);
  match(compact, /untracked: src\/new-file\.mjs/);
  match(compact, /untracked: \[sensitive file\]/);
  doesNotMatch(compact, new RegExp(fakeTok));

  let seenPrompt = '';
  const spawnCapture = (mutate) => (_bin, args) => {
    const outFile = outputFile(args), child = makeFakeChild(62811);
    let stdinBuf = '';
    child.stdin.on('data', (d) => { stdinBuf += String(d); });
    child.stdin.on('end', () => {
      seenPrompt = stdinBuf;
      if (mutate) fs.writeFileSync(join(sb.repoDir, 'src', 'index.mjs'), 'export const a = 999;\n');
      writeJson(outFile, { verdict: 'APPROVE', summary: 'Clean.', findings: [], commands_run: [] });
      child.stdout.end(); child.emit('close', 0, null);
    });
    return child;
  };

  const okRes = await runCodexReview({ cwd: sb.repoDir, prompt: 'Review src', diff_base: 'HEAD', reasoning_effort: 'max' }, {
    ...sb.baseOpts, spawnFn: spawnCapture(false),
  });
  equal(okRes.ok, true); equal(okRes.verdict, 'APPROVE'); equal(okRes.reasoning_effort, 'max');
  match(seenPrompt, /Do NOT run tests/);
  match(seenPrompt, /at most 5 batched commands/);
  match(seenPrompt, /<UNTRUSTED_REPO_DIFF>/);

  const driftRes = await runCodexReview({ cwd: sb.repoDir, prompt: 'Review drifting tree', diff_base: 'HEAD' }, {
    ...sb.baseOpts, spawnFn: spawnCapture(true),
  });
  equal(driftRes.ok, true); equal(driftRes.verdict, 'HOLD'); equal(driftRes.receipt_credited, false);
  ok(driftRes.verdict_warnings?.includes('worktree_drifted_during_review'));
  match(driftRes.summary, /Repository contents changed during review/);

  // Phase-asymmetric defaults: review defaults to 'high' and exec defaults to 'low' even when config.toml sets 'medium'.
  fs.writeFileSync(join(sb.codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "medium"\n');
  let seenReviewArgs = [];
  const revDefault = await runCodexReview({ cwd: sb.repoDir, prompt: 'Default effort check', diff_base: 'none' }, {
    ...sb.baseOpts,
    spawnFn: (_bin, args) => {
      seenReviewArgs = args.slice();
      return spawnCapture(false)(_bin, args);
    },
  });
  equal(revDefault.ok, true); equal(revDefault.reasoning_effort, 'high');
  ok(seenReviewArgs.includes('model_reasoning_effort="high"'));
});

test('codex_exec: heredoc-safe command guard, built-in quota floor & explicit timeout resumability', async (t) => {
  const sb = makeSandbox(t, 'codex-exec-guards-');
  const { wtDir } = fixtureWorktree(t, { branch: 'feat/guard-check', files: { 'src/owned.mjs': 'export const x = 1;\n', 'src/unowned.mjs': 'export const y = 2;\n' } });
  const ctx = { worktreeRoot: wtDir, ownedNormalized: ['src/owned.mjs'] };

  for (const [cmd, expected] of [
    [`/bin/zsh -lc "python3 - <<'PY'\ns = 'git commit -m fake'\nr = 'rm -rf /'\nPY"`, false],
    [`cat > src/owned.mjs <<'EOF'\n// git push origin main\nEOF`, false],
    [`/bin/zsh -lc "git -C . push origin main"`, true],
    [`/bin/zsh -lc "bash <<'EOF'\ngit reset --hard\nEOF"`, true],
    [`cat <<'EOF' | bash\ngit reset --hard\nEOF`, true],
    [`python3 - <<PY\n$(git push)\nPY`, true],
    [`python3 - <<'PY'\ngit commit -m unterminated`, true],
    [`rm -rf src/unowned.mjs`, true],
  ]) equal(isForbiddenExecCommand(cmd, ctx), expected, cmd);

  const now = 1_750_000_000_000;
  writeJson(join(sb.stateDir, 'quota-state.json'), { updatedAt: now - 10_000, codex: { fiveHourRemainingPct: 3, weeklyRemainingPct: 40 } });
  let spawned = false;
  const blocked = await runCodexExec({ cwd: wtDir, prompt: 'Edit', owned_files: ['src/owned.mjs'] }, {
    ...sb.baseOpts, now: () => now, spawnFn: () => { spawned = true; throw Error('should block'); },
  });
  equal(blocked.ok, false); equal(blocked.code, 'codex_quota_below_floor');
  equal(blocked.min_quota_pct, 5); equal(blocked.remaining_pct, 3); equal(blocked.window, 'fiveHour'); equal(spawned, false);

  const offRes = await runCodexExec({ cwd: wtDir, prompt: 'Floor=0', owned_files: ['src/owned.mjs'] }, {
    ...sb.baseOpts, now: () => now, minQuotaPct: 0, spawnFn: makeFakeExecSpawn('019a2b3c-4d5e-7f80-9a1b-000000000001'),
  });
  equal(offRes.ok, true); equal(offRes.reasoning_effort, 'low');

  writeJson(join(sb.stateDir, 'quota-state.json'), { updatedAt: now - 40 * 60_000, codex: { fiveHourRemainingPct: 1 } });
  const staleRes = await runCodexExec({ cwd: wtDir, prompt: 'Stale', owned_files: ['src/owned.mjs'] }, {
    ...sb.baseOpts, now: () => now, spawnFn: makeFakeExecSpawn('019a2b3c-4d5e-7f80-9a1b-000000000002'),
  });
  equal(staleRes.ok, true);

  const timeoutOpts = { ...sb.baseOpts, minQuotaPct: 0, timeoutMs: 30, killGraceMs: 10, killFn: () => {} };
  const mkSlow = (pid, tid) => () => {
    const child = makeFakeChild(pid);
    if (tid) setImmediate(() => child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: tid })}\n`));
    setTimeout(() => child.emit('close', null, 'SIGTERM'), 45);
    return child;
  };
  const resumable = await runCodexExec({ cwd: wtDir, prompt: 'Slow', owned_files: ['src/owned.mjs'] }, {
    ...timeoutOpts, spawnFn: mkSlow(62902, '019a2b3c-4d5e-7f80-9a1b-000000000003'),
  });
  equal(resumable.code, 'codex_timeout'); equal(resumable.resumable, true); equal(resumable.resume_block_reason, null);

  const eph = await runCodexExec({ cwd: wtDir, prompt: 'Eph slow', owned_files: ['src/owned.mjs'], ephemeral: true }, {
    ...timeoutOpts, spawnFn: mkSlow(62903, null),
  });
  equal(eph.code, 'codex_timeout'); equal(eph.resumable, false); equal(eph.resume_block_reason, 'ephemeral_session');
});

test('review prompts verify user outcomes and lock follow-up scope', () => {
  const analysis = buildCodexReviewPrompt('Plan', [], { mode: 'analysis' });
  const review = buildCodexReviewPrompt('Review');
  for (const prompt of [analysis, review]) {
    match(prompt, /coordinator summaries and claims as hypotheses/);
    match(prompt, /verbatim user goal.*up to 2 critical file:line/);
  }
  match(analysis, /decisive premise.*CHALLENGE.*disproven.*REVISE.*unverified.*dropped scope.*ALIGN/);
  match(review, /Completion Integrity.*unchanged callers.*no-op stubs.*TODO.*P1.*REVISE.*omitted:<target>/);
  doesNotMatch(buildCodexReviewPrompt('Follow-up', [], { isResume: true }), /Completion Integrity/);
});
