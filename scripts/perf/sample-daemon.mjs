#!/usr/bin/env node
/**
 * Wave 0 probe: sample live AGY Studio daemon CPU time and RSS twice over --duration seconds.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

function parseArgs(argv) {
  const opts = { label: 'baseline', outDir: '.', duration: 60 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--label' && argv[i + 1]) opts.label = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--duration' && argv[i + 1]) opts.duration = Math.max(1, Number(argv[++i]) || 60);
  }
  return opts;
}

function parsePsTimeToSeconds(raw) {
  const text = String(raw || '').trim();
  let days = 0;
  let rest = text;
  const dashIdx = rest.indexOf('-');
  if (dashIdx !== -1) {
    days = Number(rest.slice(0, dashIdx)) || 0;
    rest = rest.slice(dashIdx + 1);
  }
  const parts = rest.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Unable to parse ps time value: ${raw}`);
  }
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  if (parts.length === 1) return days * 86400 + parts[0];
  throw new Error(`Unexpected ps time format: ${raw}`);
}

function sampleProcess(pid) {
  const out = execFileSync('ps', ['-o', 'time=,rss=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  if (!out) throw new Error(`Process ${pid} not found via ps`);
  const [timeStr, rssStr] = out.split(/\s+/);
  const cpuSec = parsePsTimeToSeconds(timeStr);
  const rssKb = Number(rssStr);
  if (!Number.isFinite(rssKb)) throw new Error(`Unable to parse RSS from ps output: ${out}`);
  return { rawTime: timeStr, cpuSec: Number(cpuSec.toFixed(3)), rssKb };
}

const opts = parseArgs(process.argv.slice(2));
const pidFile = path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude', 'daemon.pid');
if (!fs.existsSync(pidFile)) {
  console.error(`daemon.pid not found at ${pidFile}`);
  process.exit(1);
}
const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
if (!Number.isInteger(pid) || pid <= 0) {
  console.error(`Invalid PID in ${pidFile}`);
  process.exit(1);
}

const t0 = performance.now();
const start = sampleProcess(pid);
await delay(opts.duration * 1000);
const end = sampleProcess(pid);
const elapsedSec = Math.max(0.001, (performance.now() - t0) / 1000);

const deltaCpuSec = Number(Math.max(0, end.cpuSec - start.cpuSec).toFixed(3));
const projected24hCpuMin = Number((((deltaCpuSec / elapsedSec) * 86400) / 60).toFixed(2));
const rssMB = Number((end.rssKb / 1024).toFixed(2));

const result = {
  name: 'daemon',
  label: opts.label,
  timestamp: new Date().toISOString(),
  pid,
  durationSec: Number(elapsedSec.toFixed(2)),
  start,
  end,
  deltaCpuSec,
  projected24hCpuMin,
  rssMB,
};

fs.mkdirSync(opts.outDir, { recursive: true });
const outPath = path.join(opts.outDir, `daemon-${opts.label}.json`);
fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ ok: true, outPath, pid, deltaCpuSec, projected24hCpuMin, rssMB }));
