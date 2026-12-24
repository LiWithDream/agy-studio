#!/usr/bin/env node
/**
 * Wave 0 probe: sample live Antigravity renderer MagaKernel stats twice over --duration seconds.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { evaluateOnAntigravityPage } from '../../studio/cdp-probe.mjs';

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

async function readKernelStats() {
  const res = await evaluateOnAntigravityPage('window.__agyStudio?.kernel?.getStats?.()');
  if (!res.ok) throw new Error(res.error || 'Failed to evaluate kernel.getStats()');
  if (!res.value || typeof res.value !== 'object') {
    throw new Error('window.__agyStudio?.kernel?.getStats?.() returned empty value');
  }
  return res.value;
}

const opts = parseArgs(process.argv.slice(2));
const start = await readKernelStats();
await delay(opts.duration * 1000);
const end = await readKernelStats();

const deltaFlushCount = Number(end.flushCount ?? 0) - Number(start.flushCount ?? 0);
const deltaSyncMoCount = Number(end.syncMoCount ?? 0) - Number(start.syncMoCount ?? 0);
const deltaLongTaskCount = Number(end.longTaskCount ?? 0) - Number(start.longTaskCount ?? 0);
const deltaLongFlushCount = Number(end.longFlushCount ?? 0) - Number(start.longFlushCount ?? 0);
const deltaLongSyncMoCount = Number(end.longSyncMoCount ?? 0) - Number(start.longSyncMoCount ?? 0);
const result = {
  name: 'renderer',
  label: opts.label,
  timestamp: new Date().toISOString(),
  durationSec: opts.duration,
  start,
  end,
  deltaFlushCount,
  avgFlushMs: Number(end.avgFlushMs ?? 0),
  maxFlushMs: Number(end.maxFlushMs ?? 0),
  lastFlushMs: Number(end.lastFlushMs ?? 0),
  flushP95Ms: Number(end.flushP95Ms ?? 0),
  flushP99Ms: Number(end.flushP99Ms ?? 0),
  deltaSyncMoCount,
  syncMoP95Ms: Number(end.syncMoP95Ms ?? 0),
  syncMoP99Ms: Number(end.syncMoP99Ms ?? 0),
  syncMoMaxMs: Number(end.syncMoMaxMs ?? 0),
  deltaLongTaskCount,
  deltaLongFlushCount,
  deltaLongSyncMoCount,
  topicStats: end.topicStats ?? {},
};

fs.mkdirSync(opts.outDir, { recursive: true });
const outPath = path.join(opts.outDir, `renderer-${opts.label}.json`);
fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({
  ok: true,
  outPath,
  deltaFlushCount,
  avgFlushMs: result.avgFlushMs,
  maxFlushMs: result.maxFlushMs,
  lastFlushMs: result.lastFlushMs,
  flushP95Ms: result.flushP95Ms,
  flushP99Ms: result.flushP99Ms,
  deltaSyncMoCount,
  syncMoP95Ms: result.syncMoP95Ms,
  syncMoP99Ms: result.syncMoP99Ms,
  deltaLongTaskCount,
}));
