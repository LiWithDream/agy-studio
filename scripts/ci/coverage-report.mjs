#!/usr/bin/env node
/**
 * Cross-platform V8 coverage collector & regression comparator using NODE_V8_COVERAGE.
 * Avoids `node --test --experimental-test-coverage` IPC/inspector deadlocks on Windows.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { isDirectEntryExecution } from '../../core/daemon/env.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));

export function collectLineCoverageFromDir({ covDir, repoRoot = REPO_ROOT }) {
  const trackedSrc = execFileSync('git', ['-C', repoRoot, 'ls-files', 'core', 'studio', 'user/src', 'remote'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((p) => /\.(mjs|js)$/.test(p) && !p.includes('/dist/') && !p.includes('prebuilt'));

  const lineDataByRel = new Map();
  const byAbsLower = new Map();

  for (const rel of trackedSrc) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, 'utf8');
    const lineStarts = [0];
    for (let i = 0; i < src.length; i += 1) {
      if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
    }
    const info = {
      lineStarts,
      totalLines: src.split('\n').length,
      srcLen: src.length,
      coveredLines: new Set(),
      instrumentedLines: new Set(),
    };
    lineDataByRel.set(rel, info);
    byAbsLower.set(abs.toLowerCase(), info);
  }

  for (const fname of fs.readdirSync(covDir).filter((f) => f.endsWith('.json'))) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(covDir, fname), 'utf8'));
    } catch {
      continue;
    }
    for (const script of data.result || []) {
      if (!script.url || !script.url.startsWith('file://')) continue;
      let fsPath;
      try {
        fsPath = fs.realpathSync.native(fileURLToPath(script.url));
      } catch {
        try {
          fsPath = fileURLToPath(script.url);
        } catch {
          continue;
        }
      }
      const info = byAbsLower.get(fsPath.toLowerCase());
      if (!info) continue;

      const events = [];
      for (const fn of script.functions || []) {
        for (const r of fn.ranges || []) events.push(r);
      }
      if (events.length === 0) continue;

      const len = info.srcLen;
      const covMask = new Int8Array(len + 1);
      covMask.fill(-1);
      events.sort((a, b) => (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset));
      for (const r of events) {
        const s = Math.max(0, Math.min(len, r.startOffset));
        const e = Math.max(s, Math.min(len, r.endOffset));
        covMask.fill(r.count > 0 ? 1 : 0, s, e);
      }

      for (let li = 0; li < info.totalLines; li += 1) {
        const lStart = info.lineStarts[li];
        const lEnd = li + 1 < info.totalLines ? info.lineStarts[li + 1] - 1 : len;
        let hasInstr = false;
        let hasHit = false;
        for (let p = lStart; p < lEnd; p += 1) {
          if (covMask[p] !== -1) {
            hasInstr = true;
            if (covMask[p] === 1) {
              hasHit = true;
              break;
            }
          }
        }
        if (hasInstr) info.instrumentedLines.add(li + 1);
        if (hasHit) info.coveredLines.add(li + 1);
      }
    }
  }

  const coverageByFile = {};
  let totalCovered = 0;
  let totalInstr = 0;
  for (const [rel, info] of lineDataByRel.entries()) {
    const instr = info.instrumentedLines.size;
    const cov = info.coveredLines.size;
    totalCovered += cov;
    totalInstr += instr;
    coverageByFile[rel] = {
      covered: cov,
      instrumented: instr,
      totalLines: info.totalLines,
      linePct: instr > 0 ? Number(((cov / instr) * 100).toFixed(2)) : 0,
    };
  }
  const overallLinePct = totalInstr > 0 ? Number(((totalCovered / totalInstr) * 100).toFixed(2)) : 0;
  return { coverageByFile, totalCovered, totalInstr, overallLinePct };
}

export function runTestCoverage({
  repoRoot = REPO_ROOT,
  baselinePath = '',
  jsonOutPath = '',
  maxDropPp = 0.5,
} = {}) {
  const covDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v8-cov-'));
  const tapTmp = path.join(covDir, '_tap.txt');
  const testFiles = fs
    .readdirSync(path.join(repoRoot, 'test'))
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join('test', f));

  const t0 = performance.now();
  const fd = fs.openSync(tapTmp, 'w');
  let res;
  try {
    const childEnv = { ...process.env, NODE_V8_COVERAGE: covDir };
    for (const key of [
      'ANTIGRAVITY_LS_ADDRESS',
      'ANTIGRAVITY_CSRF_TOKEN',
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_PROJECT_ID',
    ]) {
      delete childEnv[key];
    }
    res = spawnSync(
      process.execPath,
      ['--import', './test/hermetic-preload.mjs', '--test', '--test-reporter=tap', ...testFiles],
      {
        cwd: repoRoot,
        env: childEnv,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      }
    );
  } finally {
    fs.closeSync(fd);
  }
  const durationMs = Math.round(performance.now() - t0);
  const tapTxt = fs.readFileSync(tapTmp, 'utf8');
  fs.rmSync(tapTmp, { force: true });

  try {
    const tapSummary = {};
    for (const m of tapTxt.matchAll(/^# (\w+) (\d+(?:\.\d+)?)/gm)) {
      tapSummary[m[1]] = Number(m[2]);
    }
    const failedTests = [...tapTxt.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
    const cov = collectLineCoverageFromDir({ covDir, repoRoot });

    let regressions = [];
    if (baselinePath && fs.existsSync(baselinePath)) {
      const base = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      const prevMap = base.coverageByFile || {};
      for (const [rel, cur] of Object.entries(cov.coverageByFile)) {
        const prev = prevMap[rel];
        if (!prev || prev.instrumented === 0 || cur.instrumented === 0) continue;
        const delta = Number((cur.linePct - prev.linePct).toFixed(2));
        if (delta < -Math.abs(maxDropPp)) {
          regressions.push({ file: rel, beforePct: prev.linePct, afterPct: cur.linePct, deltaPp: delta });
        }
      }
    }

    const report = {
      exitCode: res.status ?? 1,
      durationMs,
      tapSummary,
      failedTests,
      overallLinePct: cov.overallLinePct,
      totalCovered: cov.totalCovered,
      totalInstr: cov.totalInstr,
      regressions,
      coverageByFile: cov.coverageByFile,
    };

    if (jsonOutPath) {
      fs.mkdirSync(path.dirname(jsonOutPath), { recursive: true });
      fs.writeFileSync(jsonOutPath, JSON.stringify(report, null, 2), 'utf8');
    }

    for (const [rel, v] of Object.entries(cov.coverageByFile)) {
      const pctStr = `${v.linePct.toFixed(2)}%`.padStart(7);
      console.log(`${pctStr}  (${String(v.covered).padStart(4)}/${String(v.instrumented).padStart(4)})  ${rel}`);
    }
    console.log(`\nOverall: ${cov.overallLinePct}% (${cov.totalCovered}/${cov.totalInstr} lines) | durationMs=${durationMs} | pass=${tapSummary.pass ?? 0} fail=${tapSummary.fail ?? 0}`);
    if (regressions.length > 0) {
      console.error('Coverage regressions detected:', JSON.stringify(regressions, null, 2));
      process.exitCode = 1;
    }
    return report;
  } finally {
    fs.rmSync(covDir, { recursive: true, force: true });
  }
}

if (isDirectEntryExecution(import.meta.url)) {
  const args = process.argv.slice(2);
  let baselinePath = '';
  let jsonOutPath = '';
  let maxDropPp = 0.5;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--baseline' && args[i + 1]) baselinePath = path.resolve(args[++i]);
    else if (args[i] === '--json' && args[i + 1]) jsonOutPath = path.resolve(args[++i]);
    else if (args[i] === '--max-drop' && args[i + 1]) maxDropPp = Number(args[++i]) || 0.5;
  }
  runTestCoverage({ baselinePath, jsonOutPath, maxDropPp });
}
