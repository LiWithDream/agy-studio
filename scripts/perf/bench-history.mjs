#!/usr/bin/env node
/**
 * Wave 0 benchmark: history-index.sqlite FTS search latency across 50 deterministic terms.
 * Copies the live DB (via APFS clone when supported) into a scratch file and opens read-only.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { buildHistoryQuery } from '../../core/shared/history-query.mjs';

const RECALL_POOL_SIZE = 500;
const REQUIRED_TERMS = ['worktree', 'daemon', 'opus-gate', 'history_search'];
const FALLBACK_TERMS = [
  'worktree', 'daemon', 'opus-gate', 'history_search', 'codex_review', 'codex_exec',
  'MagaKernel', 'flushCount', 'anchor-guard', 'git-guard', 'gate-check', 'compact-check',
  'codex-claim', 'cdp-probe', 'smoke-live', 'probe-host', 'dev-land', 'release-check',
  'sqlite', 'events_fts', 'file_touches', 'transcript', 'rollout', 'parseRollout',
  'studio-prefs', 'rpc-contract', 'dom-kit', 'host-overrides', 'plugin-isolation',
  'invariants', 'size-baseline', 'hermetic', 'build-hooks', 'core.gen.mjs', 'custom.js',
  'LaunchAgent', 'DevToolsActivePort', 'WebSocket', 'conversationId', 'workspacePaths',
  'PreToolUse', 'auto-compact', 'milestone-handoff', 'why-pin', 'locks.json', 'swarm',
  'subagent', 'remote/gateway', 'android', 'pwa', 'bench-harness', 'latency',
];

function parseArgs(argv) {
  const opts = { label: 'baseline', outDir: '.', passes: 3 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--label' && argv[i + 1]) opts.label = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--passes' && argv[i + 1]) opts.passes = Math.max(1, Number(argv[++i]) || 3);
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

function copyFileCloneFirst(src, dst) {
  try {
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

function collectQueryTerms(brainDir, targetCount = 50) {
  const seen = new Set();
  const terms = [];
  const add = (raw) => {
    if (typeof raw !== 'string') return;
    const t = raw.trim();
    if (!t || t.length > 120 || t.includes('\0') || seen.has(t)) return;
    seen.add(t);
    terms.push(t);
  };

  for (const req of REQUIRED_TERMS) add(req);

  try {
    const dirs = fs.readdirSync(brainDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const p = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = fs.statSync(p);
          return st.isFile() ? { p, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.p.localeCompare(b.p))
      .slice(0, 40);

    const queryRe = /"query"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
    for (const { p } of dirs) {
      if (terms.length >= targetCount) break;
      let text = '';
      try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }
      for (const line of text.split(/\r?\n/)) {
        if (!line.includes('history_search')) continue;
        queryRe.lastIndex = 0;
        let m;
        while ((m = queryRe.exec(line)) !== null) {
          try {
            add(JSON.parse(`"${m[1]}"`));
          } catch {}
          if (terms.length >= targetCount) break;
        }
        if (terms.length >= targetCount) break;
      }
    }
  } catch {}

  for (const fb of FALLBACK_TERMS) {
    if (terms.length >= targetCount) break;
    add(fb);
  }
  return terms.slice(0, targetCount);
}

const opts = parseArgs(process.argv.slice(2));
const homeDir = os.homedir();
const liveDbPath = path.join(homeDir, '.gemini', 'antigravity', 'anti-claude', 'history-index.sqlite');
const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');

if (!fs.existsSync(liveDbPath)) {
  console.error(`history-index.sqlite not found at ${liveDbPath}`);
  process.exit(1);
}

fs.mkdirSync(opts.outDir, { recursive: true });
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perf-history-'));
const copyPath = path.join(tempDir, 'history.sqlite');
const sidecars = ['-wal', '-shm'];

let db = null;
try {
  copyFileCloneFirst(liveDbPath, copyPath);
  for (const suffix of sidecars) {
    const src = liveDbPath + suffix;
    if (fs.existsSync(src)) copyFileCloneFirst(src, copyPath + suffix);
  }

  const dbBytes = fs.statSync(copyPath).size;
  const terms = collectQueryTerms(brainDir, 50);

  const runPass = (conn, allIds) => {
    const passSamples = [];
    const perTermPass = new Map();
    for (const term of terms) {
      const { sql, values } = buildHistoryQuery('search', { query: term }, allIds);
      const t0 = performance.now();
      conn.prepare(sql).all(...values, RECALL_POOL_SIZE, 0);
      const dt = performance.now() - t0;
      passSamples.push(dt);
      perTermPass.set(term, dt);
    }
    return { passSamples, perTermPass };
  };

  db = new DatabaseSync(copyPath, { readOnly: true });
  const allIds = db.prepare('SELECT cid FROM sessions').all().map((r) => r.cid);

  // Warmup pass (unrecorded)
  runPass(db, allIds);

  const allSamples = [];
  const perTermRaw = new Map(terms.map((t) => [t, []]));
  for (let pass = 0; pass < opts.passes; pass += 1) {
    const { passSamples, perTermPass } = runPass(db, allIds);
    allSamples.push(...passSamples);
    for (const [term, dt] of perTermPass) perTermRaw.get(term).push(dt);
  }
  db.close();
  db = null;

  const perTerm = {};
  for (const [term, samples] of perTermRaw) perTerm[term] = summarize(samples);

  let cold = { skipped: true, reason: 'sudo_required' };
  const purgeRes = spawnSync('sudo', ['-n', 'purge'], { stdio: 'ignore', timeout: 10_000 });
  if (purgeRes.status === 0) {
    db = new DatabaseSync(copyPath, { readOnly: true });
    const coldPass = runPass(db, allIds);
    db.close();
    db = null;
    cold = {
      skipped: false,
      overall: summarize(coldPass.passSamples),
      worktreeMs: Number((coldPass.perTermPass.get('worktree') ?? 0).toFixed(2)),
    };
  }

  const result = {
    name: 'history',
    label: opts.label,
    timestamp: new Date().toISOString(),
    dbBytes,
    sessionCount: allIds.length,
    termCount: terms.length,
    passes: opts.passes,
    overall: summarize(allSamples),
    worktree: perTerm.worktree ?? summarize([]),
    perTerm,
    cold,
  };

  const outPath = path.join(opts.outDir, `history-${opts.label}.json`);
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({
    ok: true,
    outPath,
    dbMB: Number((dbBytes / (1024 * 1024)).toFixed(1)),
    overallP50: result.overall.p50,
    overallP95: result.overall.p95,
    worktreeP50: result.worktree.p50,
    coldSkipped: Boolean(cold.skipped),
  }));
} finally {
  if (db) {
    try { db.close(); } catch {}
  }
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
