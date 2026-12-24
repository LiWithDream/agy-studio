#!/usr/bin/env node
/**
 * Wave 0 performance benchmark orchestrator.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const PERF_DIR = path.dirname(__filename);

function getForbiddenOutDirs() {
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'config'),
    path.join(home, '.gemini', 'antigravity', 'anti-claude'),
    path.join(home, '.gemini', 'antigravity', 'conversations'),
  ].map((p) => path.resolve(p));
}

function isInsideOrEqual(targetPath, baseDir) {
  const rel = path.relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveSafeOutDir(rawOutDir) {
  if (!rawOutDir) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perf-'));
  }
  const resolved = path.resolve(rawOutDir);
  let canonical = resolved;
  try {
    let probe = resolved;
    const tail = [];
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      canonical = path.join(fs.realpathSync(probe), ...tail);
    }
  } catch {}

  for (const forbidden of getForbiddenOutDirs()) {
    let canonicalForbidden = forbidden;
    try {
      if (fs.existsSync(forbidden)) canonicalForbidden = fs.realpathSync(forbidden);
    } catch {}
    if (isInsideOrEqual(resolved, forbidden) || isInsideOrEqual(canonical, canonicalForbidden)) {
      throw new Error(`Refusing to write benchmark output inside live state directory: ${forbidden}`);
    }
  }
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}

function parseArgs(argv) {
  const opts = {
    label: 'baseline',
    outDir: '',
    only: null,
    rendererDuration: 60,
    daemonDuration: 60,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--label' && argv[i + 1]) opts.label = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--only' && argv[i + 1]) {
      opts.only = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--renderer-duration' && argv[i + 1]) {
      opts.rendererDuration = Math.max(1, Number(argv[++i]) || 60);
    } else if (arg === '--daemon-duration' && argv[i + 1]) {
      opts.daemonDuration = Math.max(1, Number(argv[++i]) || 60);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
let outDir;
try {
  outDir = resolveSafeOutDir(opts.outDir);
} catch (err) {
  console.error(`[perf:bench] ${err?.message || err}`);
  process.exit(1);
}

const TASKS = [
  { id: 'hooks', script: 'bench-hooks.mjs', extraArgs: [] },
  { id: 'history', script: 'bench-history.mjs', extraArgs: [] },
  { id: 'rollout', script: 'bench-rollout.mjs', extraArgs: [] },
  { id: 'renderer', script: 'probe-renderer.mjs', extraArgs: ['--duration', String(opts.rendererDuration)] },
  { id: 'daemon', script: 'sample-daemon.mjs', extraArgs: ['--duration', String(opts.daemonDuration)] },
];

const selected = opts.only ? TASKS.filter((t) => opts.only.has(t.id)) : TASKS;
if (selected.length === 0) {
  console.error('No valid benchmark tasks selected.');
  process.exit(1);
}

const summary = [];
let failed = false;

for (const task of selected) {
  const scriptPath = path.join(PERF_DIR, task.script);
  const args = [scriptPath, '--label', opts.label, '--out-dir', outDir, ...task.extraArgs];
  console.log(`[perf:bench] running ${task.id}...`);
  const res = spawnSync(process.execPath, args, { stdio: 'inherit' });
  const ok = !res.error && !res.signal && res.status === 0;
  summary.push({ id: task.id, ok, status: res.status ?? 1, ...(res.signal ? { signal: res.signal } : {}) });
  if (!ok) failed = true;
}

console.log(JSON.stringify({ label: opts.label, outDir, results: summary }, null, 2));
if (failed) process.exit(1);
