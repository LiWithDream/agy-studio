import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildStudioBundle, stripCssComments, STYLE_FILES } from '../studio/build.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');

function getDesktopCssFiles() {
  const studioCss = fs
    .readdirSync(path.join(REPO, 'studio', 'styles'))
    .filter((f) => f.endsWith('.css'))
    .sort()
    .map((f) => `studio/styles/${f}`);
  return [...studioCss, 'user/custom.css', 'core/base.css'];
}

function parseZTokens(tokensCss) {
  const map = new Map();
  const re = /(--agy-z-[a-z0-9-]+)\s*:\s*(\d+)\s*;/g;
  let m;
  while ((m = re.exec(tokensCss)) !== null) {
    map.set(m[1], Number(m[2]));
  }
  return map;
}

test('00-tokens.css is first in STYLE_FILES and all studio/styles/*.css files are registered', async () => {
  assert.equal(STYLE_FILES[0], '00-tokens.css', '00-tokens.css must be first in STYLE_FILES');
  const diskFiles = fs
    .readdirSync(path.join(REPO, 'studio', 'styles'))
    .filter((f) => f.endsWith('.css'))
    .sort();
  assert.deepEqual([...STYLE_FILES].sort(), diskFiles, 'STYLE_FILES must match all studio/styles/*.css');

  const { cssBlock } = await buildStudioBundle({ allowPrebuilt: false });
  const firstHeaderIdx = cssBlock.indexOf('/* --- studio/styles/');
  assert.ok(firstHeaderIdx !== -1);
  assert.ok(
    cssBlock.slice(firstHeaderIdx, firstHeaderIdx + 80).includes('/* --- studio/styles/00-tokens.css --- */'),
    'Compiled cssBlock must emit 00-tokens.css first'
  );
});

test('00-tokens.css defines canonical --agy-{category}-{name} tokens and strictly ordered frozen z-index layer scale', () => {
  const tokensCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', '00-tokens.css'), 'utf8');

  for (const prefix of ['--agy-color-', '--agy-space-', '--agy-radius-', '--agy-font-', '--agy-shadow-', '--agy-motion-', '--agy-z-']) {
    assert.ok(tokensCss.includes(prefix), `Missing token category ${prefix} in 00-tokens.css`);
  }

  const zMap = parseZTokens(tokensCss);
  const frozenExpected = {
    '--agy-z-raised': 20,
    '--agy-z-sticky': 30,
    '--agy-z-dock': 60,
    '--agy-z-dropdown': 950,
    '--agy-z-popover': 9500,
    '--agy-z-overlay': 99992,
    '--agy-z-host-dock': 2147482600,
    '--agy-z-host-popover': 2147482900,
    '--agy-z-host-backdrop': 2147482950,
    '--agy-z-host-modal': 2147483000,
    '--agy-z-host-toast': 2147483640,
    '--agy-z-host-tooltip': 2147483646,
    '--agy-z-max': 2147483647,
  };
  for (const [k, v] of Object.entries(frozenExpected)) {
    assert.equal(zMap.get(k), v, `Frozen z-index token ${k} must remain ${v}`);
  }

  const orderedChain = [
    '--agy-z-raised',
    '--agy-z-sticky',
    '--agy-z-sticky-2',
    '--agy-z-dock',
    '--agy-z-dock-2',
    '--agy-z-dropdown',
    '--agy-z-popover',
    '--agy-z-popover-2',
    '--agy-z-overlay',
    '--agy-z-overlay-2',
    '--agy-z-host-dock',
    '--agy-z-host-popover',
    '--agy-z-host-backdrop',
    '--agy-z-host-modal',
    '--agy-z-host-toast',
    '--agy-z-host-tooltip',
    '--agy-z-max',
  ];
  for (let i = 1; i < orderedChain.length; i++) {
    const prevName = orderedChain[i - 1];
    const curName = orderedChain[i];
    const prevVal = zMap.get(prevName);
    const curVal = zMap.get(curName);
    assert.ok(Number.isFinite(prevVal) && Number.isFinite(curVal), `Missing z-token ${prevName} or ${curName}`);
    assert.ok(prevVal < curVal, `Expected ${prevName} (${prevVal}) < ${curName} (${curVal})`);
  }
});

test('Zero literal z-index > 5, valid token refs, fallback safety in standalone sheets, and exact relative stacking order vs baseline', () => {
  const tokensCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', '00-tokens.css'), 'utf8');
  const zMap = parseZTokens(tokensCss);
  const files = getDesktopCssFiles();

  const resolvedByFileSelector = [];
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(txt.includes(':has('), false, `${rel} must contain zero :has()`);
    assert.equal(/@layer\b/.test(txt), false, `${rel} must not use @layer (unlayered host Tailwind beats @layer)`);

    const lines = txt.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/\bz-index\s*:\s*([^;]+);/);
      if (!m) continue;
      const expr = m[1].replace(/\s*!important\b/, '').trim();
      const varMatch = expr.match(/^var\(\s*(--agy-z-[a-z0-9-]+)\s*(?:,\s*(\d+)\s*)?\)$/);
      if (varMatch) {
        const [, tok, fb] = varMatch;
        assert.ok(zMap.has(tok), `${rel}:${i + 1} references unknown z-index token ${tok}`);
        if (rel === 'user/custom.css' || rel === 'core/base.css') {
          assert.ok(fb !== undefined, `${rel}:${i + 1} must provide numeric fallback inside var(${tok}, <N>)`);
          assert.equal(Number(fb), zMap.get(tok), `${rel}:${i + 1} fallback ${fb} must match ${tok} (${zMap.get(tok)})`);
        }
        resolvedByFileSelector.push({ rel, line: i + 1, value: zMap.get(tok), tok });
      } else if (/^-?\d+$/.test(expr)) {
        const num = Number(expr);
        assert.ok(num <= 5, `${rel}:${i + 1} has forbidden literal z-index > 5: ${num}`);
      } else {
        assert.ok(expr === 'auto' || expr === 'inherit', `${rel}:${i + 1} unexpected z-index value: ${expr}`);
      }
    }
  }

  // Verify exact relative stacking order across all 17 z-index > 5 layers matches baseline:
  // folder-menu (20) < crumb-menu (30) < projects-view (42) < model-menu (60) < mention-popover (65)
  // < settings-drawer == drag-ghost (9500) < quota-popover (9999) < autonomy-menu (99992) < wt-menu (99999)
  // < conv-project-menu (2147482600) < sbp-sort-menu (2147482900)
  // < project-modal == row/action-menu (2147483640) < subagent-menu (2147483646) < usage-tooltip == live-metrics-tooltip (2147483647)
  assert.equal(resolvedByFileSelector.length, 17, `Expected 17 tokenized z-index > 5 rules, got ${resolvedByFileSelector.length}`);
  const findVal = (relSubstr, expectedVal) => {
    const hit = resolvedByFileSelector.find((r) => r.rel.endsWith(relSubstr) && r.value === expectedVal);
    assert.ok(hit, `Missing expected resolved z-index=${expectedVal} in ${relSubstr}`);
    return hit.value;
  };
  const vFolder = findVal('projects-pickers-tasks.css', 20);
  const vCrumb = findVal('projects-detail-composer.css', 30);
  const vProjView = findVal('projects-grid-modal.css', 42);
  const vModelMenu = findVal('projects-detail-composer.css', 60);
  const vMention = findVal('projects-pickers-tasks.css', 65);
  const vDrawer = findVal('studio-settings.css', 9500);
  const vGhost = findVal('user/custom.css', 9500);
  const vQuota = findVal('composer-bar-undo.css', 9999);
  const vAutoMenu = findVal('autonomy-pill.css', 99992);
  const vWtMenu = findVal('topbar-worktree.css', 99999);
  const vConvMenu = findVal('topbar-worktree.css', 2147482600);
  const vSortMenu = findVal('sidebar-projects.css', 2147482900);
  const vProjModal = findVal('projects-grid-modal.css', 2147483640);
  const vRowMenu = findVal('sidebar-recents-settings.css', 2147483640);
  const vSubMenu = findVal('footer-capsules.css', 2147483646);
  const vUsageTip = findVal('overview-usage.css', 2147483647);
  const vMetricsTip = findVal('core/base.css', 2147483647);

  assert.ok(
    vFolder < vCrumb &&
      vCrumb < vProjView &&
      vProjView < vModelMenu &&
      vModelMenu < vMention &&
      vMention < vDrawer &&
      vDrawer === vGhost &&
      vGhost < vQuota &&
      vQuota < vAutoMenu &&
      vAutoMenu < vWtMenu &&
      vWtMenu < vConvMenu &&
      vConvMenu < vSortMenu &&
      vSortMenu < vProjModal &&
      vProjModal === vRowMenu &&
      vRowMenu < vSubMenu &&
      vSubMenu < vUsageTip &&
      vUsageTip === vMetricsTip,
    'Relative z-index stacking order must match baseline exactly'
  );
});

test('Disciplined !important reduction on isolated Studio containers without mass-removing host overrides', () => {
  const files = getDesktopCssFiles();
  let totalImportant = 0;
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(REPO, rel), 'utf8');
    totalImportant += (txt.match(/!important/g) || []).length;
  }
  // Baseline prior to refactor was 7080; isolated Studio container cleanup cuts > 4000 declarations.
  assert.ok(totalImportant <= 3500, `Expected disciplined !important reduction <= 3500 (got ${totalImportant})`);
  assert.ok(totalImportant >= 2000, `Expected host/Tailwind !important guards to remain intact (got ${totalImportant})`);

  const quotaPopoverCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'quota-popover.css'), 'utf8');
  assert.equal((quotaPopoverCss.match(/!important/g) || []).length, 0, 'quota-popover.css should have zero !important');

  const wtMenuCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'topbar-worktree.css'), 'utf8');
  const convMenuStart = wtMenuCss.indexOf('#agy-conv-project-menu {');
  const convMenuEnd = wtMenuCss.indexOf('#ag-claude-ov-sections .ag-ov-hdr-actions');
  assert.ok(convMenuStart !== -1 && convMenuEnd > convMenuStart);
  assert.equal(
    wtMenuCss.slice(convMenuStart, convMenuEnd).includes('!important'),
    false,
    '#agy-conv-project-menu rules must not require !important'
  );
});

test('Dark base rules in topbar-worktree.css use zero-specificity :where() so attribute modifiers win in dark mode', () => {
  const css = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'topbar-worktree.css'), 'utf8');

  const pairs = [
    {
      darkBase: ':where(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-git {',
      darkHover: ':where(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-git:hover {',
      forbiddenIs: ':is(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-git {',
      modifier: '#agy-conv-project-bar .ag-cpb-git[data-worktree="true"] {',
    },
    {
      darkBase: ':where(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-gov {',
      forbiddenIs: ':is(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-gov {',
      modifier: '#agy-conv-project-bar .ag-cpb-gov[data-kind="down"] {',
    },
    {
      darkBase: ':where(html[data-ag-theme-mode="dark"] body, body.dark) #ag-claude-projects-view .ag-pd-gov-pill {',
      forbiddenIs: ':is(html[data-ag-theme-mode="dark"] body, body.dark) #ag-claude-projects-view .ag-pd-gov-pill {',
      modifier: '#ag-claude-projects-view .ag-pd-gov-pill[data-kind="down"] {',
    },
  ];

  for (const { darkBase, darkHover, forbiddenIs, modifier } of pairs) {
    assert.equal(css.includes(forbiddenIs), false, `Must not use high-specificity :is() dark base: ${forbiddenIs}`);
    const baseIdx = css.indexOf(darkBase);
    const modIdx = css.indexOf(modifier);
    assert.ok(baseIdx !== -1, `Expected zero-specificity dark base rule: ${darkBase}`);
    assert.ok(modIdx > baseIdx, `Expected modifier rule (${modifier}) to appear after dark base rule`);
    if (darkHover) {
      const hoverIdx = css.indexOf(darkHover);
      assert.ok(hoverIdx > baseIdx && hoverIdx < modIdx, `Expected dark hover rule (${darkHover}) between base and modifier`);
    }
  }
});

test('stripCssComments preserves /* inside double/single-quoted strings and data URLs while stripping real comments', () => {
  const input = [
    '/* leading comment with "quotes" and \'apostrophe\' */',
    '.a { content: "/* keep double */"; background: url("data:image/svg+xml,/*keep-svg*/"); } /* inline */',
    ".b { content: '/* keep single */'; font-family: \"a\\\"/* keep escaped */\"; }",
    '/* multi',
    '   line comment */',
    '.c { color: red; }',
  ].join('\n');

  const out = stripCssComments(input);
  assert.equal(out.includes('leading comment'), false);
  assert.equal(out.includes('inline'), false);
  assert.equal(out.includes('multi'), false);
  assert.ok(out.includes('content: "/* keep double */";'));
  assert.ok(out.includes('url("data:image/svg+xml,/*keep-svg*/")'));
  assert.ok(out.includes("content: '/* keep single */';"));
  assert.ok(out.includes('font-family: "a\\"/* keep escaped */";'));
  assert.ok(out.includes('.c { color: red; }'));
});
