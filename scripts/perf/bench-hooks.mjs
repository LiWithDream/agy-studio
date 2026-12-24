#!/usr/bin/env node
/**
 * Wave 0 benchmark: deployed plugin hooks (with per-hook matching event payloads) + Node startup floor.
 * Runs in an isolated temp HOME and temp git repo; never touches live ~/.gemini state.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

function parseArgs(argv) {
  const opts = { label: 'baseline', outDir: '.', iterations: 30, pluginRoot: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--label' && argv[i + 1]) opts.label = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--iterations' && argv[i + 1]) opts.iterations = Math.max(1, Number(argv[++i]) || 30);
    else if (arg === '--plugin-root' && argv[i + 1]) opts.pluginRoot = argv[++i];
  }
  return opts;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const round = (n) => Number(n.toFixed(2));
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    max: round(sorted[sorted.length - 1] ?? 0),
    mean: round(sorted.length ? sum / sorted.length : 0),
  };
}

function runBench(cmd, args, { input, env, cwd, iterations }) {
  const samples = [];
  const failures = [];
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    const res = spawnSync(cmd, args, {
      input,
      env,
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15_000,
    });
    const dt = performance.now() - t0;
    if (res.error || res.signal || res.status !== 0) {
      failures.push({
        iter: i,
        status: res.status,
        signal: res.signal || null,
        error: res.error ? String(res.error.message || res.error) : null,
        stderr: String(res.stderr || '').trim().slice(0, 200) || null,
      });
      continue;
    }
    samples.push(dt);
  }
  const stats = summarize(samples);
  if (failures.length > 0) {
    return { ...stats, failed: failures.length, firstFailure: failures[0] };
  }
  return stats;
}

const opts = parseArgs(process.argv.slice(2));
const realHome = os.homedir();
const pluginsDir = opts.pluginRoot ? path.resolve(opts.pluginRoot) : path.join(realHome, '.gemini', 'config', 'plugins');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bench-hooks-'));
const tempHome = path.join(tempRoot, 'home');
const tempRepo = path.join(tempRoot, 'repo');

let hadError = false;
try {
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(tempRepo, { recursive: true });

  execFileSync('git', ['init', '-q', '-b', 'feat/bench'], { cwd: tempRepo });
  execFileSync('git', ['config', 'user.name', 'bench'], { cwd: tempRepo });
  execFileSync('git', ['config', 'user.email', 'bench@local'], { cwd: tempRepo });
  const sampleFile = path.join(tempRepo, 'sample.txt');
  fs.writeFileSync(sampleFile, 'hello\n', 'utf8');
  execFileSync('git', ['add', 'sample.txt'], { cwd: tempRepo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tempRepo });

  const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome };

  const preToolPayloads = [
    {
      name: 'run_command_ls',
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { id: 'toolu_01', name: 'run_command', args: { CommandLine: 'ls' } },
        conversationId: 'bench-0000',
        cwd: tempRepo,
        workspacePaths: [tempRepo],
      }),
    },
    {
      name: 'run_command_git_status',
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { id: 'toolu_01', name: 'run_command', args: { CommandLine: 'git status' } },
        conversationId: 'bench-0000',
        cwd: tempRepo,
        workspacePaths: [tempRepo],
      }),
    },
    {
      name: 'edit_file',
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'toolu_01',
          name: 'edit_file',
          args: { Path: sampleFile, Target: 'hello', Replacement: 'world' },
        },
        conversationId: 'bench-0000',
        cwd: tempRepo,
        workspacePaths: [tempRepo],
      }),
    },
  ];

  const compactPayloads = [
    {
      name: 'stop_idle',
      body: JSON.stringify({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
        conversationId: 'bench-0000',
        cwd: tempRepo,
        workspacePaths: [tempRepo],
      }),
    },
  ];

  const codexPayloads = [
    {
      name: 'codex_review',
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'toolu_01',
          name: 'mcp_maga-codex_maga-codex_codex_review',
          args: { cwd: tempRepo, prompt: 'bench' },
        },
        conversationId: 'bench-0000',
        cwd: tempRepo,
        workspacePaths: [tempRepo],
      }),
    },
    {
      name: 'non_codex_mcp',
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'toolu_01',
          name: 'call_mcp_tool',
          args: { ServerName: 'other', ToolName: 'noop', Arguments: {} },
        },
        conversationId: 'bench-0000',
        cwd: tempRepo,
        workspacePaths: [tempRepo],
      }),
    },
  ];

  const HOOKS = [
    { id: 'anchor-guard', rel: 'maga-anchors/hooks/anchor-guard.mjs', payloads: preToolPayloads },
    { id: 'git-guard', rel: 'maga-git-workflow/hooks/git-guard.mjs', payloads: preToolPayloads },
    { id: 'gate-check', rel: 'maga-opus-gate/hooks/gate-check.mjs', payloads: preToolPayloads },
    { id: 'compact-check', rel: 'maga-auto-compact/hooks/compact-check.mjs', payloads: compactPayloads },
    { id: 'codex-claim', rel: 'maga-codex/hooks/codex-claim.mjs', payloads: codexPayloads },
  ];

  const cases = {};
  cases.node_floor = runBench(process.execPath, ['-e', '0'], {
    input: '',
    env,
    cwd: tempRepo,
    iterations: opts.iterations,
  });
  if (cases.node_floor.failed) hadError = true;

  for (const hook of HOOKS) {
    const hookPath = path.join(pluginsDir, hook.rel);
    if (!fs.existsSync(hookPath)) {
      cases[`${hook.id}:missing`] = { error: `Hook not found: ${hookPath}` };
      hadError = true;
      continue;
    }
    for (const p of hook.payloads) {
      const stats = runBench(process.execPath, [hookPath], {
        input: p.body,
        env,
        cwd: tempRepo,
        iterations: opts.iterations,
      });
      cases[`${hook.id}:${p.name}`] = stats;
      if (stats.failed) hadError = true;
    }
  }

  const result = {
    name: 'hooks',
    label: opts.label,
    timestamp: new Date().toISOString(),
    ok: !hadError,
    cases,
  };

  fs.mkdirSync(opts.outDir, { recursive: true });
  const outPath = path.join(opts.outDir, `hooks-${opts.label}.json`);
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: !hadError, outPath, nodeFloorP50: cases.node_floor.p50 }));
  if (hadError) process.exitCode = 1;
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
