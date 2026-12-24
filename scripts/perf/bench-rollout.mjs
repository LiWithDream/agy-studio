#!/usr/bin/env node
/**
 * Wave 0 benchmark: parseRolloutAnsweredQuestions on the largest Codex rollout JSONL
 * under ~/.codex/sessions, appending 1 valid JSONL line per iteration to simulate a live thread.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseRolloutAnsweredQuestions } from '../../remote/gateway/codex-rollouts.mjs';

function parseArgs(argv) {
  const opts = { label: 'baseline', outDir: '.', iterations: 20 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--label' && argv[i + 1]) opts.label = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--iterations' && argv[i + 1]) opts.iterations = Math.max(1, Number(argv[++i]) || 20);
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

function findLargestJsonl(rootDir) {
  let best = { path: '', size: -1 };
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.isSymbolicLink?.()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          if (st.size > best.size) best = { path: full, size: st.size };
        } catch {}
      }
    }
  }
  return best;
}

const opts = parseArgs(process.argv.slice(2));
const sessionsDir = path.join(os.homedir(), '.codex', 'sessions');
const largest = findLargestJsonl(sessionsDir);
if (!largest.path) {
  console.error(`No .jsonl rollout files found under ${sessionsDir}`);
  process.exit(1);
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bench-rollout-'));
try {
  const tempFile = path.join(tempDir, path.basename(largest.path));
  fs.copyFileSync(largest.path, tempFile);

  const samples = [];
  for (let i = 0; i < opts.iterations; i += 1) {
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: { type: 'agent_message', turn_id: `bench-turn-${i}`, message: `bench tick ${i}` },
    }) + '\n';
    fs.appendFileSync(tempFile, line, 'utf8');
    const t0 = performance.now();
    parseRolloutAnsweredQuestions(tempFile, 'bench-thread');
    samples.push(performance.now() - t0);
  }

  const stats = summarize(samples);
  const result = {
    name: 'rollout',
    label: opts.label,
    timestamp: new Date().toISOString(),
    fileBytes: largest.size,
    ...stats,
  };

  fs.mkdirSync(opts.outDir, { recursive: true });
  const outPath = path.join(opts.outDir, `rollout-${opts.label}.json`);
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: true, outPath, fileBytes: largest.size, p50: stats.p50, p95: stats.p95, max: stats.max }));
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
