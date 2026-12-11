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

  assert.equal(parseRunArgs(['--surface', 'docs']).surface, 'docs');
  assert.equal(parseRunArgs(['--surface=docs']).surface, 'docs');
  assert.equal(parseRunArgs(['--surface', 'all']).surface, 'all');
  assert.equal(parseRunArgs(['--surface', 'unknown']).surface, 'all');
});

test('selectScenarios filters by surface (including docs) and regex/substring filter', () => {
  const scenarios = [
    { id: 'desktop-overview', surface: 'desktop', title: 'Overview', tags: ['usage'] },
    { id: 'pwa-mobile-list', surface: 'pwa', title: 'Mobile List', tags: ['mobile'] },
    { id: 'pwa-desktop-960', surface: 'pwa', title: 'Cramped 960', tags: ['desktop'] },
    { id: 'docs-en-home', surface: 'docs', title: 'Docs Home', tags: ['docs', 'en'] },
  ];
  assert.equal(selectScenarios(scenarios, { surface: 'all' }).length, 4);
  assert.equal(selectScenarios(scenarios, { surface: 'pwa' }).length, 2);
  assert.equal(selectScenarios(scenarios, { surface: 'docs' }).length, 1);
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

test('aggregateResults and formatMarkdownReport include docs surface stats and skip notes', () => {
  const summaryWithDocs = aggregateResults(
    [
      {
        id: 'desktop-ok',
        surface: 'desktop',
        viewport: { width: 1440, height: 900 },
        ok: true,
        durationMs: 500,
        findings: [],
        screenshots: ['d.png'],
      },
      {
        id: 'docs-en-home',
        surface: 'docs',
        viewport: { width: 1440, height: 900 },
        ok: true,
        durationMs: 600,
        findings: [],
        screenshots: ['docs.png'],
      },
    ],
    { workers: 2, tabsPerWorker: 2, rounds: 1, elapsedMs: 1100 }
  );
  assert.equal(summaryWithDocs.ok, true);
  assert.deepEqual(summaryWithDocs.totals.bySurface.docs, {
    scenarios: 1,
    passed: 1,
    failed: 0,
    errors: 0,
    warnings: 0,
    screenshots: 1,
  });
  const mdDocs = formatMarkdownReport(summaryWithDocs);
  assert.match(mdDocs, /docs: 1\/1 passed/);
  assert.match(mdDocs, /`docs-en-home` \| docs/);

  const summarySkippedDocs = aggregateResults(
    [
      {
        id: 'desktop-ok',
        surface: 'desktop',
        viewport: { width: 1440, height: 900 },
        ok: true,
        durationMs: 400,
        findings: [],
        screenshots: [],
      },
    ],
    {
      workers: 1,
      tabsPerWorker: 2,
      rounds: 1,
      elapsedMs: 400,
      surfaces: {
        desktop: { enabled: true, active: true },
        docs: { enabled: true, active: false, skipped: true, skipReason: 'dist missing' },
      },
      notes: ['Docs surface skipped: dist missing'],
    }
  );
  assert.equal(summarySkippedDocs.ok, true);
  const mdSkipped = formatMarkdownReport(summarySkippedDocs);
  assert.match(mdSkipped, /docs: skipped \(dist missing\)/);
  assert.match(mdSkipped, /Docs surface skipped: dist missing/);
});

test('evaluateAuditSnapshot flags broken_media (broken img and collapsed non-decorative svg)', () => {
  const res = evaluateAuditSnapshot({
    brokenMedia: [
      { kind: 'img', selector: 'img.wallpaper', src: '/missing.webp', complete: true, naturalWidth: 0 },
      { kind: 'img', selector: 'img.pending', src: '/slow.png', complete: false, naturalWidth: 0 },
      { kind: 'img', selector: 'img.healthy', src: '/ok.png', complete: true, naturalWidth: 640 },
      { kind: 'svg', selector: 'svg.qr-code', width: 0, height: 18, parentWidth: 160, parentHeight: 160, decorative: false },
      { kind: 'svg', selector: 'svg.deco', width: 0, height: 0, parentWidth: 40, parentHeight: 40, decorative: true },
      { kind: 'svg', selector: 'svg.zero-parent', width: 0, height: 0, parentWidth: 0, parentHeight: 0, decorative: false },
    ],
  });
  const mediaIssues = res.findings.filter((f) => f.code === 'broken_media');
  assert.equal(mediaIssues.length, 3);
  assert.ok(mediaIssues.every((f) => f.severity === 'error'));
  assert.deepEqual(
    mediaIssues.map((f) => f.selector),
    ['img.wallpaper', 'img.pending', 'svg.qr-code']
  );

  const disabled = evaluateAuditSnapshot(
    { brokenMedia: [{ kind: 'img', selector: 'img.wallpaper', complete: true, naturalWidth: 0 }] },
    { checkBrokenMedia: false }
  );
  assert.equal(disabled.findings.filter((f) => f.code === 'broken_media').length, 0);
});

test('evaluateAuditSnapshot flags backdrop_filter_violation (win32, composer, nested) and honors ignoreNestedBackdropSelectors', () => {
  const win32Res = evaluateAuditSnapshot({
    platform: 'win32',
    backdropFilterElements: [
      { selector: 'div.agy-glass-card', backdropFilter: 'blur(12px)' },
    ],
  });
  const win32Viol = win32Res.findings.filter((f) => f.code === 'backdrop_filter_violation');
  assert.equal(win32Viol.length, 1);
  assert.equal(win32Viol[0].severity, 'error');
  assert.equal(win32Viol[0].detail.kind, 'win32_blur');

  const darwinClean = evaluateAuditSnapshot({
    platform: 'darwin',
    backdropFilterElements: [
      { selector: 'div.agy-glass-card', backdropFilter: 'blur(12px)' },
    ],
  });
  assert.equal(darwinClean.findings.filter((f) => f.code === 'backdrop_filter_violation').length, 0);

  const composerAndNested = evaluateAuditSnapshot({
    platform: 'darwin',
    backdropFilterElements: [
      { selector: 'div#antigravity.agentSidePanelInputBox', id: 'antigravity.agentSidePanelInputBox', backdropFilter: 'blur(10px)' },
      { selector: 'div.surface-composer', backdropFilter: 'blur(8px)' },
      { selector: 'div.agy-inner-pill', backdropFilter: 'blur(6px)', ancestorSelector: 'div.agy-drawer', ancestorBackdropFilter: 'blur(16px)' },
    ],
  });
  const cnViol = composerAndNested.findings.filter((f) => f.code === 'backdrop_filter_violation');
  assert.equal(cnViol.length, 3);
  assert.deepEqual(
    cnViol.map((f) => f.detail.kind),
    ['composer_blur', 'composer_blur', 'nested_blur']
  );

  const ignoredNested = evaluateAuditSnapshot(
    {
      platform: 'darwin',
      backdropFilterElements: [
        { selector: 'div.agy-inner-pill', backdropFilter: 'blur(6px)', ancestorSelector: 'div.agy-drawer', ancestorBackdropFilter: 'blur(16px)' },
      ],
    },
    { ignoreNestedBackdropSelectors: ['.agy-inner-pill'] }
  );
  assert.equal(ignoredNested.findings.filter((f) => f.code === 'backdrop_filter_violation').length, 0);
});

test('evaluateAuditSnapshot flags unlabelled_control while accepting all accessible label sources', () => {
  const res = evaluateAuditSnapshot({
    interactives: [
      { selector: 'button.icon-only', tag: 'button', innerText: '', rect: { width: 36, height: 36 } },
      { selector: 'div.role-btn', tag: 'div', role: 'button', innerText: '', rect: { width: 36, height: 36 } },
      { selector: 'a.empty-link', tag: 'a', hasHref: true, innerText: '', rect: { width: 36, height: 36 } },
      { selector: 'button.text-ok', tag: 'button', innerText: 'Save', rect: { width: 64, height: 36 } },
      { selector: 'button.aria-ok', tag: 'button', innerText: '', ariaLabel: 'Close', rect: { width: 36, height: 36 } },
      { selector: 'button.labelledby-ok', tag: 'button', innerText: '', ariaLabelledByText: 'Settings', rect: { width: 36, height: 36 } },
      { selector: 'button.title-ok', tag: 'button', innerText: '', title: 'Copy', rect: { width: 36, height: 36 } },
      { selector: 'a.img-alt-ok', tag: 'a', hasHref: true, innerText: '', imgAlt: 'AGY Studio Home', rect: { width: 36, height: 36 } },
      { selector: 'button.svg-title-ok', tag: 'button', innerText: '', svgTitle: 'Refresh', rect: { width: 36, height: 36 } },
      { selector: 'input.chk', tag: 'input', type: 'checkbox', innerText: '', rect: { width: 16, height: 16 } },
    ],
  });
  const unlabelled = res.findings.filter((f) => f.code === 'unlabelled_control');
  assert.equal(unlabelled.length, 3);
  assert.ok(unlabelled.every((f) => f.severity === 'error'));
  assert.deepEqual(
    unlabelled.map((f) => f.selector),
    ['button.icon-only', 'div.role-btn', 'a.empty-link']
  );
});

test('evaluateAuditSnapshot flags broken_anchor only when checkBrokenAnchors is enabled', () => {
  const snap = {
    brokenAnchors: [
      { selector: 'a.toc-missing', href: '#missing-section', hash: 'missing-section', text: 'Missing' },
      { selector: 'a.bare-hash', href: '#', hash: '', text: 'Top' },
      { selector: 'a.valid-hash', href: '#intro', hash: 'intro', targetExists: true, text: 'Intro' },
    ],
  };
  const defaultOff = evaluateAuditSnapshot(snap);
  assert.equal(defaultOff.findings.filter((f) => f.code === 'broken_anchor').length, 0);

  const enabled = evaluateAuditSnapshot(snap, { checkBrokenAnchors: true });
  const anchorIssues = enabled.findings.filter((f) => f.code === 'broken_anchor');
  assert.equal(anchorIssues.length, 1);
  assert.equal(anchorIssues[0].severity, 'error');
  assert.equal(anchorIssues[0].selector, 'a.toc-missing');
});

test('evaluateAuditSnapshot elevates extreme single-line squeezes to severe_truncation error', () => {
  const res = evaluateAuditSnapshot({
    truncatedElements: [
      { selector: 'span.agy-hlb-radar-text', clientWidth: 6, scrollWidth: 166, singleLine: true, text: '3 repo pitfalls active' },
      { selector: 'span.edge-severe', clientWidth: 28, scrollWidth: 70, singleLine: true, text: 'Long label' },
      { selector: 'span.mild-narrow', clientWidth: 24, scrollWidth: 40, singleLine: true, text: 'Short' },
      { selector: 'div.multiline-box', clientWidth: 20, scrollWidth: 90, singleLine: false, text: 'Wrapped text' },
      { selector: 'span.normal-ellipsis', clientWidth: 120, scrollWidth: 280, singleLine: true, text: 'Normal ellipsis truncation' },
    ],
  });
  const severe = res.findings.filter((f) => f.code === 'severe_truncation');
  const normal = res.findings.filter((f) => f.code === 'truncated_text');
  assert.equal(res.ok, false);
  assert.deepEqual(severe.map((f) => f.selector), ['span.agy-hlb-radar-text', 'span.edge-severe']);
  assert.ok(severe.every((f) => f.severity === 'error'));
  assert.deepEqual(normal.map((f) => f.selector), ['span.mild-narrow', 'div.multiline-box', 'span.normal-ellipsis']);
  assert.ok(normal.every((f) => f.severity === 'warning'));
});

test('evaluateAuditSnapshot small_tap_target resolves checkbox/radio labels, WCAG inline links, and pseudo-element hit areas', () => {
  const res = evaluateAuditSnapshot(
    {
      interactives: [
        // Exempt / expanded controls (should NOT trigger small_tap_target)
        { selector: 'input#chk-wrapped', tag: 'input', type: 'checkbox', rect: { width: 16, height: 16 }, labelRect: { width: 120, height: 36 } },
        { selector: 'input#radio-for', tag: 'input', type: 'radio', rect: { width: 16, height: 16 }, labelRect: { width: 96, height: 34 } },
        { selector: 'a.prose-link', tag: 'a', display: 'inline', text: 'Read more', rect: { width: 64, height: 18 } },
        {
          selector: 'button.pseudo-expanded',
          tag: 'button',
          text: 'Close',
          position: 'relative',
          rect: { width: 20, height: 20 },
          pseudoBox: { pseudo: '::after', width: 36, height: 36, position: 'absolute', content: '""', pointerEvents: 'auto' },
        },
        // Real small targets (MUST still trigger small_tap_target)
        { selector: 'input#chk-bare', tag: 'input', type: 'checkbox', rect: { width: 16, height: 16 } },
        { selector: 'input#chk-tiny-lbl', tag: 'input', type: 'checkbox', rect: { width: 16, height: 16 }, labelRect: { width: 22, height: 20 } },
        { selector: 'a.inline-flex-btn', tag: 'a', display: 'inline-flex', text: 'Go', rect: { width: 20, height: 20 } },
        {
          selector: 'button.static-pseudo',
          tag: 'button',
          text: 'X',
          position: 'static',
          rect: { width: 20, height: 20 },
          pseudoBox: { pseudo: '::after', width: 40, height: 40, position: 'absolute', content: '""', pointerEvents: 'auto' },
        },
        {
          selector: 'button.pe-none-pseudo',
          tag: 'button',
          text: 'Y',
          position: 'relative',
          rect: { width: 20, height: 20 },
          pseudoBox: { pseudo: '::before', width: 40, height: 40, position: 'absolute', content: '""', pointerEvents: 'none' },
        },
        {
          selector: 'button.skinny-pseudo',
          tag: 'button',
          text: 'Z',
          position: 'relative',
          rect: { width: 60, height: 20 },
          pseudoBox: { pseudo: '::before', width: 2, height: 40, position: 'absolute', content: '""', pointerEvents: 'auto' },
        },
      ],
    },
    { checkTapTargets: true, minTapTargetPx: 32 }
  );

  const tapIssues = res.findings.filter((f) => f.code === 'small_tap_target');
  assert.deepEqual(
    tapIssues.map((f) => f.selector),
    [
      'input#chk-bare',
      'input#chk-tiny-lbl',
      'a.inline-flex-btn',
      'button.static-pseudo',
      'button.pe-none-pseudo',
      'button.skinny-pseudo',
    ]
  );
  assert.equal(res.findings.filter((f) => f.code === 'unlabelled_control').length, 0);
});
