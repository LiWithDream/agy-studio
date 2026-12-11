/**
 * Hermetic unit tests for the parallel real-Chrome UI E2E runner and audit engine
 * (`scripts/ui-e2e/{run,audit-checks,chrome-pool}.mjs`). Requires zero Chrome binary.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compositeRgba,
  computeContrastRatio,
  evaluateAuditSnapshot,
  parseCssRgba,
} from '../scripts/ui-e2e/audit-checks.mjs';
import { resolveChromeBinary } from '../scripts/ui-e2e/chrome-pool.mjs';
import {
  aggregateResults,
  formatMarkdownReport,
  parseRunArgs,
  selectScenarios,
} from '../scripts/ui-e2e/run.mjs';

test('parseRunArgs parses concurrency, surface, rounds, filter, and flags cleanly', () => {
  const defaults = parseRunArgs([]);
  assert.equal(defaults.surface, 'all');
  assert.equal(defaults.workers, 4);
  assert.equal(defaults.tabsPerWorker, 4);
  assert.equal(defaults.rounds, 1);
  assert.equal(defaults.jsonOnly, false);

  const custom = parseRunArgs([
    '--surface=pwa',
    '--workers',
    '99',
    '--tabs-per-worker',
    '12',
    '--rounds=3',
    '--filter',
    'mobile-list',
    '--json',
    '--fail-on-warnings',
  ]);
  assert.equal(custom.surface, 'pwa');
  assert.equal(custom.workers, 16, 'workers clamped to 16');
  assert.equal(custom.tabsPerWorker, 8, 'tabsPerWorker clamped to 8');
  assert.equal(custom.rounds, 3);
  assert.equal(custom.filter, 'mobile-list');
  assert.equal(custom.jsonOnly, true);
  assert.equal(custom.failOnWarnings, true);
});

test('selectScenarios filters by surface and regex/substring filter', () => {
  const scenarios = [
    { id: 'desktop-overview', surface: 'desktop', title: 'Overview', tags: ['usage'] },
    { id: 'pwa-mobile-list', surface: 'pwa', title: 'Mobile List', tags: ['mobile'] },
    { id: 'pwa-desktop-960', surface: 'pwa', title: 'Cramped 960', tags: ['desktop'] },
  ];
  assert.equal(selectScenarios(scenarios, { surface: 'all' }).length, 3);
  assert.equal(selectScenarios(scenarios, { surface: 'pwa' }).length, 2);
  assert.equal(selectScenarios(scenarios, { surface: 'pwa', filter: 'mobile' }).length, 1);
  assert.equal(selectScenarios(scenarios, { surface: 'all', filter: '[invalid-regex' }).length, 0);
});

test('WCAG RGBA parser, alpha compositing, and contrast math match spec', () => {
  const white = parseCssRgba('rgb(255, 255, 255)');
  const black = parseCssRgba('rgba(0, 0, 0, 1)');
  assert.deepEqual(white, { r: 255, g: 255, b: 255, a: 1 });
  assert.ok(Math.abs(computeContrastRatio(black, white) - 21) < 0.01);

  const halfBlack = parseCssRgba('rgba(0, 0, 0, 0.5)');
  const comp = compositeRgba(halfBlack, white);
  assert.ok(Math.abs(comp.r - 127.5) < 1 && comp.a === 1);

  const badTerracotta = parseCssRgba('rgb(240, 122, 82)');
  const goodTerracotta = parseCssRgba('rgb(184, 68, 30)');
  assert.ok(computeContrastRatio(white, badTerracotta) < 3.0);
  assert.ok(computeContrastRatio(white, goodTerracotta) >= 4.5);
});

test('evaluateAuditSnapshot flags overflow, occlusion, animation leaks, math, and contrast', () => {
  const result = evaluateAuditSnapshot(
    {
      viewport: { innerWidth: 375, innerHeight: 667 },
      scrollWidth: 420,
      colorScheme: 'dark',
      diagnostics: {
        consoleErrors: [{ text: 'TypeError: boom' }],
        pageErrors: [],
        failedRequests: [{ url: 'http://127.0.0.1/app.js', status: 500 }],
      },
      overlays: [
        {
          selector: '#agy-maga-settings-drawer',
          rect: { left: 10, top: -12, right: 360, bottom: 500 },
          occluded: true,
          topElement: '#agy-autonomy-menu',
        },
      ],
      infiniteAnimations: [{ selector: 'span.agy-sub-live-dot', animationName: 'agySpeedBreathe' }],
      mathErrors: [{ kind: 'math_overflow', selector: 'math', containerSelector: '.rc-step', overflowPx: 42 }],
      textSamples: [
        {
          selector: 'button#rc-pair-submit',
          fg: 'rgb(255, 255, 255)',
          bgChain: ['rgb(240, 122, 82)'],
          fontSizePx: 14,
          fontWeight: 600,
          text: 'Pair',
        },
      ],
      truncatedElements: [{ selector: '.agy-usage-models', scrollWidth: 284, clientWidth: 280, text: 'Usage' }],
    },
    { checkWin32LiteAnimations: true, strictTruncation: true }
  );

  assert.equal(result.ok, false);
  const codes = new Set(result.findings.map((f) => f.code));
  assert.ok(codes.has('console_error'));
  assert.ok(codes.has('failed_request'));
  assert.ok(codes.has('horizontal_page_overflow'));
  assert.ok(codes.has('overlay_clipped_viewport'));
  assert.ok(codes.has('overlay_occluded'));
  assert.ok(codes.has('win32_lite_animation_leak'));
  assert.ok(codes.has('math_render_error'));
  assert.ok(codes.has('low_contrast'));
  assert.ok(codes.has('truncated_text'));
  assert.equal(result.findings, result.issues, 'findings aliases issues for caller compatibility');
});

test('aggregateResults and formatMarkdownReport produce deterministic summaries', () => {
  const summary = aggregateResults(
    [
      {
        id: 'desktop-ok',
        surface: 'desktop',
        viewport: { width: 1440, height: 900 },
        ok: true,
        durationMs: 1200,
        findings: [],
        screenshots: ['a.png'],
      },
      {
        id: 'pwa-fail',
        surface: 'pwa',
        viewport: { width: 375, height: 667 },
        ok: false,
        durationMs: 1800,
        findings: [{ severity: 'error', code: 'low_contrast', selector: '.btn', message: 'Low contrast' }],
        screenshots: ['b.png'],
      },
    ],
    { workers: 4, tabsPerWorker: 4, rounds: 1, elapsedMs: 3000 }
  );

  assert.equal(summary.ok, false);
  assert.equal(summary.totals.passed, 1);
  assert.equal(summary.totals.failed, 1);
  assert.equal(summary.totals.errors, 1);
  assert.equal(summary.totals.screenshots, 2);
  const md = formatMarkdownReport(summary);
  assert.match(md, /1\/2 passed/);
  assert.match(md, /`low_contrast`/);
  assert.match(md, /`pwa-fail`/);
});

test('resolveChromeBinary returns string without throwing even for nonexistent override', () => {
  const res = resolveChromeBinary('/nonexistent/path/to/chrome-does-not-exist');
  assert.equal(typeof res, 'string');
});
