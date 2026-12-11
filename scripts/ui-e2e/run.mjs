#!/usr/bin/env node
/**
 * Parallel Real-Chrome UI Automation Runner for AGY Studio (`npm run test:ui:chrome`).
 * Spawns isolated headless Google Chrome instances with concurrent incognito BrowserContexts
 * to test Desktop Injected UI (`user/custom.js` + `studio/entry.mjs` + `studio/styles/*.css`),
 * Remote Control PWA (`remote/pwa/dist` with real WebCrypto + WS), VitePress Docs Site
 * (`docs-site/.vitepress/dist`), and optional Live Desktop probes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { auditPage } from './audit-checks.mjs';
import { createChromePool, resolveChromeBinary } from './chrome-pool.mjs';
import { startDesktopHarnessServer } from './desktop-harness.mjs';
import { getDesktopScenarios } from './desktop-scenarios.mjs';
import { startDocsHarnessServer } from './docs-harness.mjs';
import { getDocsScenarios } from './docs-scenarios.mjs';
import { startPwaHarnessServer } from './pwa-harness.mjs';
import { getPwaScenarios } from './pwa-scenarios.mjs';

const __filename = fileURLToPath(import.meta.url);
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const normExecPath = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));

function clampInt(raw, fallback, min, max) {
  const n = parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function parseRunArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  let surface = 'all';
  let workers = 4;
  let tabsPerWorker = 4;
  let rounds = 1;
  let filter = '';
  let outDir = '';
  let chromeBin = '';
  let includeLive = false;
  let jsonOnly = false;
  let failOnWarnings = false;

  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const takeValue = () => (eqIdx > 0 ? raw.slice(eqIdx + 1) : i + 1 < args.length ? String(args[++i] ?? '') : '');

    if (flag === '--surface') {
      const v = takeValue().trim().toLowerCase();
      if (v === 'all' || v === 'desktop' || v === 'pwa' || v === 'docs' || v === 'live') surface = v;
    } else if (flag === '--workers') {
      workers = clampInt(takeValue(), 4, 1, 16);
    } else if (flag === '--tabs-per-worker' || flag === '--tabs') {
      tabsPerWorker = clampInt(takeValue(), 4, 1, 8);
    } else if (flag === '--rounds') {
      rounds = clampInt(takeValue(), 1, 1, 50);
    } else if (flag === '--filter') {
      filter = takeValue().trim();
    } else if (flag === '--out-dir') {
      outDir = takeValue().trim();
    } else if (flag === '--chrome-bin') {
      chromeBin = takeValue().trim();
    } else if (flag === '--include-live') {
      includeLive = true;
    } else if (flag === '--json') {
      jsonOnly = true;
    } else if (flag === '--fail-on-warnings') {
      failOnWarnings = true;
    }
  }

  return {
    surface,
    workers,
    tabsPerWorker,
    rounds,
    filter,
    outDir,
    chromeBin,
    includeLive,
    jsonOnly,
    failOnWarnings,
  };
}

export function selectScenarios(scenarios = [], { surface = 'all', filter = '' } = {}) {
  const list = Array.isArray(scenarios) ? scenarios : [];
  let re = null;
  if (filter) {
    try {
      re = new RegExp(filter, 'i');
    } catch {
      const lower = filter.toLowerCase();
      re = { test: (s) => String(s || '').toLowerCase().includes(lower) };
    }
  }
  return list.filter((s) => {
    if (!s || typeof s.id !== 'string') return false;
    if (surface !== 'all' && s.surface !== surface) return false;
    if (re && !re.test(`${s.id} ${s.title || ''} ${(s.tags || []).join(' ')}`)) return false;
    return true;
  });
}

export function aggregateResults(results = [], meta = {}) {
  const list = Array.isArray(results) ? results : [];
  const byCode = new Map();
  const bySurface = {};
  let passed = 0;
  let failed = 0;
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalScreenshots = 0;

  for (const r of list) {
    const findings = Array.isArray(r?.findings) ? r.findings : [];
    const errors = findings.filter((f) => f?.severity === 'error');
    const warnings = findings.filter((f) => f?.severity !== 'error');
    const shotCount = Array.isArray(r?.screenshots) ? r.screenshots.length : 0;
    totalErrors += errors.length;
    totalWarnings += warnings.length;
    totalScreenshots += shotCount;
    const isOk = Boolean(r?.ok) && errors.length === 0 && (!meta.failOnWarnings || warnings.length === 0);
    if (isOk) passed += 1;
    else failed += 1;

    const surf = String(r?.surface || 'unknown');
    if (!bySurface[surf]) {
      bySurface[surf] = { scenarios: 0, passed: 0, failed: 0, errors: 0, warnings: 0, screenshots: 0 };
    }
    bySurface[surf].scenarios += 1;
    if (isOk) bySurface[surf].passed += 1;
    else bySurface[surf].failed += 1;
    bySurface[surf].errors += errors.length;
    bySurface[surf].warnings += warnings.length;
    bySurface[surf].screenshots += shotCount;

    for (const f of findings) {
      const code = String(f?.code || 'unknown');
      let entry = byCode.get(code);
      if (!entry) {
        entry = { code, severity: f?.severity || 'warning', count: 0, scenarios: [], samples: [] };
        byCode.set(code, entry);
      }
      entry.count += 1;
      if (f?.severity === 'error') entry.severity = 'error';
      if (r?.id && !entry.scenarios.includes(r.id)) entry.scenarios.push(r.id);
      if (entry.samples.length < 5) {
        entry.samples.push({
          scenario: r?.id || '',
          selector: f?.selector || '',
          message: String(f?.message || '').slice(0, 180),
        });
      }
    }
  }

  const findingGroups = Array.from(byCode.values()).sort(
    (a, b) => (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1) || b.count - a.count
  );

  return {
    ok: failed === 0 && totalErrors === 0 && (!meta.failOnWarnings || totalWarnings === 0),
    timestamp: new Date().toISOString(),
    meta,
    totals: {
      scenarios: list.length,
      passed,
      failed,
      errors: totalErrors,
      warnings: totalWarnings,
      screenshots: totalScreenshots,
      bySurface,
    },
    findingGroups,
    results: list,
  };
}

export function formatMarkdownReport(summary) {
  const t = summary?.totals || {};
  const bySurface = t.bySurface && typeof t.bySurface === 'object' ? t.bySurface : {};
  const surfaceMeta = summary?.meta?.surfaces && typeof summary.meta.surfaces === 'object' ? summary.meta.surfaces : {};
  const surfaceParts = [];
  const seenSurfaces = new Set();
  for (const [name, stats] of Object.entries(bySurface)) {
    seenSurfaces.add(name);
    surfaceParts.push(`${name}: ${stats.passed}/${stats.scenarios} passed (${stats.errors}E/${stats.warnings}W)`);
  }
  for (const [name, info] of Object.entries(surfaceMeta)) {
    if (seenSurfaces.has(name) || !info?.enabled) continue;
    if (info.skipped) {
      surfaceParts.push(`${name}: skipped (${info.skipReason || 'unavailable'})`);
    }
  }
  const notes = Array.isArray(summary?.meta?.notes) ? summary.meta.notes.filter(Boolean) : [];

  const lines = [
    '# AGY Studio Parallel Real-Chrome UI Automation Report',
    '',
    `- **Status**: ${summary?.ok ? 'PASS' : 'FAIL'}`,
    `- **Timestamp**: ${summary?.timestamp || ''}`,
    `- **Concurrency**: ${summary?.meta?.workers || 0} Chrome workers × ${summary?.meta?.tabsPerWorker || 0} tabs (${(summary?.meta?.workers || 0) * (summary?.meta?.tabsPerWorker || 0)} parallel renderers), ${summary?.meta?.rounds || 1} round(s)`,
    `- **Elapsed**: ${summary?.meta?.elapsedMs || 0} ms`,
    `- **Scenarios**: ${t.passed || 0}/${t.scenarios || 0} passed (${t.failed || 0} failed)`,
    ...(surfaceParts.length > 0 ? [`- **Surfaces**: ${surfaceParts.join(' · ')}`] : []),
    `- **Findings**: ${t.errors || 0} errors, ${t.warnings || 0} warnings, ${t.screenshots || 0} screenshots`,
    ...(notes.length > 0 ? [`- **Notes**: ${notes.join('; ')}`] : []),
    '',
    '## Findings by Category',
    '',
  ];

  const groups = Array.isArray(summary?.findingGroups) ? summary.findingGroups : [];
  if (groups.length === 0) {
    lines.push('No layout, contrast, stacking, console, or accessibility findings detected.');
  } else {
    lines.push('| Code | Severity | Count | Affected Scenarios | Sample |');
    lines.push('| :--- | :--- | ---: | :--- | :--- |');
    for (const g of groups) {
      const scList = g.scenarios.slice(0, 4).join(', ') + (g.scenarios.length > 4 ? ` (+${g.scenarios.length - 4})` : '');
      const sample = g.samples[0] ? `${g.samples[0].selector || '-'} — ${g.samples[0].message}`.replace(/\|/g, '\\|') : '';
      lines.push(`| \`${g.code}\` | ${g.severity} | ${g.count} | ${scList} | ${sample} |`);
    }
  }

  lines.push('', '## Scenario Matrix', '', '| Scenario | Surface | Viewport | Status | Errors | Warnings | Duration |', '| :--- | :--- | :--- | :--- | ---: | ---: | ---: |');
  for (const r of summary?.results || []) {
    const findings = Array.isArray(r.findings) ? r.findings : [];
    const errCount = findings.filter((f) => f?.severity === 'error').length;
    const warnCount = findings.length - errCount;
    const vp = r.viewport ? `${r.viewport.width}x${r.viewport.height}` : '-';
    const st = r.ok && errCount === 0 ? 'PASS' : 'FAIL';
    lines.push(`| \`${r.id}\` | ${r.surface || '-'} | ${vp} | ${st} | ${errCount} | ${warnCount} | ${r.durationMs || 0}ms |`);
  }

  return `${lines.join('\n')}\n`;
}

async function runSingleScenario({ pool, scenario, round, screenshotDir }) {
  const startedAt = Date.now();
  const roundPrefix = round > 1 ? `r${round}-` : '';
  const scDir = path.join(screenshotDir, `${roundPrefix}${scenario.id}`);
  fs.mkdirSync(scDir, { recursive: true });

  try {
    const out = await pool.runTask(async (page) => {
      if (scenario.viewport) {
        await page.setViewport(scenario.viewport);
      }
      if (scenario.colorScheme || scenario.reducedMotion) {
        await page.emulateMedia({
          colorScheme: scenario.colorScheme || 'light',
          reducedMotion: scenario.reducedMotion || 'no-preference',
        });
      }
      return await scenario.run({ page, auditPage, screenshotDir: scDir });
    });

    const findings = Array.isArray(out?.findings) ? out.findings : [];
    const assertions = Array.isArray(out?.assertions) ? out.assertions : [];
    const failedAssertions = assertions.filter((a) => a && a.ok === false);
    for (const a of failedAssertions) {
      findings.push({
        severity: 'error',
        code: a.code || 'assertion_failed',
        selector: a.selector || '',
        message: a.message || a.name || 'Assertion failed',
        detail: a.detail || null,
      });
    }
    const hasErrors = findings.some((f) => f?.severity === 'error');
    return {
      id: round > 1 ? `${scenario.id}#r${round}` : scenario.id,
      baseId: scenario.id,
      round,
      surface: scenario.surface,
      title: scenario.title || scenario.id,
      viewport: scenario.viewport || null,
      colorScheme: scenario.colorScheme || 'light',
      ok: Boolean(out?.ok !== false) && !hasErrors,
      durationMs: Date.now() - startedAt,
      findings,
      assertions,
      screenshots: Array.isArray(out?.screenshots) ? out.screenshots : [],
      meta: out?.meta || null,
    };
  } catch (err) {
    return {
      id: round > 1 ? `${scenario.id}#r${round}` : scenario.id,
      baseId: scenario.id,
      round,
      surface: scenario.surface,
      title: scenario.title || scenario.id,
      viewport: scenario.viewport || null,
      colorScheme: scenario.colorScheme || 'light',
      ok: false,
      durationMs: Date.now() - startedAt,
      findings: [
        {
          severity: 'error',
          code: 'scenario_exception',
          selector: '',
          message: String(err?.stack || err?.message || err),
          detail: null,
        },
      ],
      assertions: [],
      screenshots: [],
      meta: null,
    };
  }
}

export async function runUiSuite(rawOpts = {}) {
  const opts = { ...parseRunArgs([]), ...rawOpts };
  const chromeBin = resolveChromeBinary(opts.chromeBin);
  if (!chromeBin) {
    throw new Error('Google Chrome / Chromium binary not found. Set CHROME_BIN or --chrome-bin.');
  }

  const outDir = opts.outDir || fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ui-e2e-report-'));
  const screenshotDir = path.join(outDir, 'screenshots');
  fs.mkdirSync(screenshotDir, { recursive: true });

  const startedAt = Date.now();
  let desktopServer = null;
  let pwaServer = null;
  let docsServer = null;
  let pool = null;

  const cleanup = async () => {
    await Promise.allSettled([
      pool ? pool.close() : Promise.resolve(),
      desktopServer && typeof desktopServer.close === 'function' ? desktopServer.close() : Promise.resolve(),
      pwaServer && typeof pwaServer.close === 'function' ? pwaServer.close() : Promise.resolve(),
      docsServer && typeof docsServer.close === 'function' ? docsServer.close() : Promise.resolve(),
    ]);
  };

  const onSignal = () => {
    cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const needDesktop = opts.surface === 'all' || opts.surface === 'desktop';
    const needPwa = opts.surface === 'all' || opts.surface === 'pwa';
    const needDocs = opts.surface === 'all' || opts.surface === 'docs';
    const docsRequired = opts.surface === 'docs';

    const [dSrv, pSrv, docsSrv] = await Promise.all([
      needDesktop ? startDesktopHarnessServer() : Promise.resolve(null),
      needPwa ? startPwaHarnessServer() : Promise.resolve(null),
      needDocs ? startDocsHarnessServer({ required: docsRequired }) : Promise.resolve(null),
    ]);
    desktopServer = dSrv;
    pwaServer = pSrv;
    docsServer = docsSrv;

    const docsSkipped = Boolean(docsServer?.skipped);
    const docsSkipReason = docsSkipped ? String(docsServer?.skipReason || docsServer?.reason || 'docs-site build unavailable') : '';
    const docsActive = Boolean(docsServer && !docsSkipped && docsServer.baseUrl);

    const allScenarios = [
      ...(desktopServer ? getDesktopScenarios(desktopServer.baseUrl) : []),
      ...(pwaServer ? getPwaScenarios(pwaServer.baseUrl) : []),
      ...(docsActive ? getDocsScenarios(docsServer.baseUrl) : []),
    ];
    const selected = selectScenarios(allScenarios, { surface: opts.surface, filter: opts.filter });

    const effectiveWorkers = selected.length > 0 ? Math.min(opts.workers, selected.length) : 0;
    const allResults = [];
    if (selected.length > 0) {
      pool = await createChromePool({
        workers: effectiveWorkers,
        tabsPerWorker: opts.tabsPerWorker,
        chromeBin,
      });

      for (let round = 1; round <= opts.rounds; round += 1) {
        const roundResults = await Promise.all(
          selected.map((scenario) => runSingleScenario({ pool, scenario, round, screenshotDir }))
        );
        allResults.push(...roundResults);
      }
    }

    const notes = [];
    if (docsSkipped) {
      notes.push(`Docs surface skipped: ${docsSkipReason}`);
    }

    const summary = aggregateResults(allResults, {
      surface: opts.surface,
      workers: effectiveWorkers,
      tabsPerWorker: opts.tabsPerWorker,
      rounds: opts.rounds,
      filter: opts.filter,
      outDir,
      screenshotDir,
      chromeBin,
      elapsedMs: Date.now() - startedAt,
      failOnWarnings: opts.failOnWarnings,
      surfaces: {
        desktop: { enabled: needDesktop, active: Boolean(desktopServer) },
        pwa: { enabled: needPwa, active: Boolean(pwaServer) },
        docs: {
          enabled: needDocs,
          active: docsActive,
          skipped: docsSkipped,
          ...(docsSkipReason ? { skipReason: docsSkipReason } : {}),
        },
      },
      ...(notes.length > 0 ? { notes } : {}),
    });

    fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(outDir, 'report.md'), formatMarkdownReport(summary), 'utf8');
    return summary;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await cleanup();
  }
}

async function main() {
  const opts = parseRunArgs(process.argv.slice(2));
  const summary = await runUiSuite(opts);
  if (opts.jsonOnly) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(
      `${formatMarkdownReport(summary)}\nReport JSON: ${path.join(summary.meta.outDir, 'report.json')}\nScreenshots: ${summary.meta.screenshotDir}\n`
    );
  }
  process.exit(summary.ok ? 0 : 1);
}

const isDirectEntry = (() => {
  try {
    const argvPath = process.argv[1];
    if (!argvPath) return false;
    return normExecPath(realpathNative(argvPath)) === normExecPath(realpathNative(__filename));
  } catch {
    return pathToFileURL(process.argv[1] || '').href === import.meta.url;
  }
})();

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`[ui-e2e] fatal: ${err?.stack || err?.message || err}\n`);
    process.exit(1);
  });
}
