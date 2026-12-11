import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import esbuild from 'esbuild';
import { REPO, gitLsFiles, readSrc } from './helpers/repo.mjs';

const UNSAFE_DOM_RE = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;

// All studio/modules/*.mjs must stay Pure-DOM (zero innerHTML/outerHTML/insertAdjacentHTML/document.write).
const HTML_TEMPLATE_STUDIO_MODULES = new Set([]);

function stripJsComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

test('L0 Static: zero :has() CSS selectors and zero 100dvh in desktop & remote stylesheets', () => {
  const cssTargets = gitLsFiles(['user/custom.css', 'studio/styles', 'remote/pwa', 'core/runtime.js']).filter(
    (rel) => (rel.endsWith('.css') || rel === 'core/runtime.js') && !rel.startsWith('remote/pwa/dist/')
  );
  assert.ok(cssTargets.length >= 10, `expected >= 10 CSS/runtime targets, got ${cssTargets.length}`);

  for (const rel of cssTargets) {
    const body = readSrc(rel);
    assert.equal(body.includes(':has('), false, `${rel} must contain zero :has() rules`);
    if (rel.startsWith('remote/pwa/')) {
      assert.equal(/height:\s*100dvh/.test(body), false, `${rel} must avoid height: 100dvh`);
    }
  }
});

test('L0 Static: Pure-DOM safety (zero unsafe HTML sinks in Remote PWA & Pure-DOM studio modules, zero MutationObserver in settings/remote-tap)', () => {
  const pwaSources = gitLsFiles(['remote/pwa']).filter(
    (rel) => /\.(?:html|js|mjs|css)$/.test(rel) && !rel.startsWith('remote/pwa/dist/')
  );
  assert.ok(pwaSources.length >= 6, 'expected Remote PWA source files');
  for (const rel of pwaSources) {
    const src = rel.endsWith('.mjs') || rel.endsWith('.js') ? stripJsComments(readSrc(rel)) : readSrc(rel);
    assert.equal(UNSAFE_DOM_RE.test(src), false, `Unsafe DOM HTML API forbidden in ${rel}`);
  }

  const pureDomStudioMods = gitLsFiles(['studio/modules', 'studio/shared/autonomy-icons.mjs', 'studio/shared/dom-kit.mjs']).filter(
    (rel) => rel.endsWith('.mjs') && !HTML_TEMPLATE_STUDIO_MODULES.has(rel)
  );
  assert.ok(pureDomStudioMods.length >= 15);
  for (const rel of pureDomStudioMods) {
    const code = stripJsComments(readSrc(rel));
    assert.equal(UNSAFE_DOM_RE.test(code), false, `Pure-DOM module ${rel} must not use unsafe HTML sinks`);
  }

  // Enforce Pure-DOM & reject cryptic ae69b8f hand-minification helpers across all settings/*.mjs on disk
  const settingsDir = path.join(REPO, 'studio', 'modules', 'settings');
  const settingsFiles = fs.readdirSync(settingsDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(settingsFiles.length >= 5);
  for (const fname of settingsFiles) {
    const rel = `studio/modules/settings/${fname}`;
    const code = stripJsComments(readSrc(rel));
    assert.equal(UNSAFE_DOM_RE.test(code), false, `Settings module ${rel} must not use unsafe HTML sinks`);
    assert.equal(
      /\b(?:dv|sp|bt|sw|swList|seg|dr|optG)\s*\(/.test(code) || /\bconst\s+(?:dv|sp|bt|sw|swList|seg|dr|optG)\b/.test(code),
      false,
      `${rel} must use semantic Pure-DOM helpers instead of cryptic dv/sp/bt/sw/dr/optG shorthands`
    );
  }

  const noObserverMods = gitLsFiles(['studio/modules/settings', 'studio/modules/studio-settings.mjs', 'user/src/modules']).filter(
    (rel) => rel.endsWith('.mjs') && (rel.startsWith('studio/') || path.posix.basename(rel).startsWith('remote-tap'))
  );
  for (const rel of noObserverMods) {
    const code = stripJsComments(readSrc(rel));
    assert.equal(/\bMutationObserver\b/.test(code), false, `${rel} must not spawn MutationObserver`);
  }
});

test('L0 Static: repo-wide <2000-line ceiling, shrink-only size-baseline ratchet, and thin orchestrator caps', () => {
  const sizeBaseline = JSON.parse(readSrc('test/size-baseline.json'));
  assert.equal(sizeBaseline.schema, 1);
  assert.equal(sizeBaseline.defaultMaxLines, 2000);
  const excludedPrefixes = Array.isArray(sizeBaseline.excludedPrefixes) ? sizeBaseline.excludedPrefixes : [];
  const ratchetMap = sizeBaseline.oversizeRatchet || {};

  const trackedFiles = gitLsFiles();
  const trackedSet = new Set(trackedFiles);

  for (const [ratchetRel, cap] of Object.entries(ratchetMap)) {
    assert.equal(trackedSet.has(ratchetRel), true, `Stale size-baseline.json entry: ${ratchetRel}`);
    const lines = readSrc(ratchetRel).replace(/\r\n/g, '\n').split('\n').length;
    assert.ok(
      lines >= sizeBaseline.defaultMaxLines,
      `Ratcheted file ${ratchetRel} is now ${lines} lines (< ${sizeBaseline.defaultMaxLines}); remove from test/size-baseline.json`
    );
    assert.ok(lines <= cap, `Monotonic ratchet violated for ${ratchetRel}: ${lines} > ${cap}`);
  }

  for (const rel of trackedFiles) {
    if (excludedPrefixes.some((p) => rel.startsWith(p))) continue;
    if (!/\.(mjs|js|css|kt)$/.test(rel)) continue;
    const abs = path.join(REPO, rel);
    if (!fs.existsSync(abs)) continue;
    const lineCount = readSrc(rel).replace(/\r\n/g, '\n').split('\n').length;
    if (!(rel in ratchetMap)) {
      assert.ok(lineCount < sizeBaseline.defaultMaxLines, `Tracked source ${rel} must be < ${sizeBaseline.defaultMaxLines} lines (got ${lineCount})`);
    }
  }

  const countLines = (rel) => readSrc(rel).replace(/\r\n/g, '\n').split('\n').length;
  assert.ok(countLines('core/daemon.mjs') < 350, `core/daemon.mjs must stay < 350 lines (got ${countLines('core/daemon.mjs')})`);
  assert.ok(countLines('studio/modules/studio-settings.mjs') < 550, `studio-settings.mjs must stay < 550 lines (got ${countLines('studio/modules/studio-settings.mjs')})`);
  assert.ok(countLines('studio/modules/subagent-footer.mjs') < 550, `subagent-footer.mjs must stay < 550 lines (got ${countLines('studio/modules/subagent-footer.mjs')})`);
});

test('L0 Static: in-process JS/ESM syntax check across all tracked source files', () => {
  const jsFiles = gitLsFiles().filter(
    (rel) =>
      /\.(mjs|js)$/.test(rel) &&
      !rel.startsWith('test/') &&
      !rel.startsWith('vendor/') &&
      !rel.startsWith('remote/pwa/dist/') &&
      rel !== 'user/custom.js'
  );
  assert.ok(jsFiles.length >= 100);
  for (const rel of jsFiles) {
    const src = readSrc(rel).replace(/^#![^\n]*\n/, '\n');
    try {
      esbuild.transformSync(src, { loader: 'js', format: 'esm', sourcefile: rel });
    } catch (err) {
      assert.fail(`Syntax error in ${rel}: ${err?.message || err}`);
    }
  }
});

test('L0 Static: user bundle stays untracked, all user/src modules are reachable from entry, and remote gateway/shared stay zero-dep', () => {
  assert.match(readSrc('.gitignore'), /^user\/custom\.js$/m);
  assert.deepEqual(gitLsFiles(['user/custom.js']), [], 'compiled user/custom.js must remain untracked');

  // Derive user/src module reachability from user/src/entry.mjs without a hard-coded module list
  const userMods = new Set(gitLsFiles(['user/src']).filter((rel) => rel.endsWith('.mjs')));
  assert.ok(userMods.has('user/src/entry.mjs'), 'expected user/src/entry.mjs in git index');
  const importRe = /(?:import|export)\s+(?:[^'"`]*?\s+from\s+)?['"](\.[^'"]+\.mjs)['"]/g;
  const visited = new Set();
  const queue = ['user/src/entry.mjs'];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur) || !userMods.has(cur)) continue;
    visited.add(cur);
    const src = readSrc(cur);
    importRe.lastIndex = 0;
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(cur), m[1]));
      if (userMods.has(next) && !visited.has(next)) queue.push(next);
    }
  }
  const unreachable = [...userMods].filter((m) => !visited.has(m));
  assert.deepEqual(unreachable, [], `Orphaned user/src module(s) not reachable from user/src/entry.mjs: ${unreachable.join(', ')}`);

  // Remote gateway & shared must use Node built-ins or relative imports only
  for (const rel of gitLsFiles(['remote/gateway', 'remote/shared']).filter((f) => f.endsWith('.mjs'))) {
    const src = readSrc(rel);
    importRe.lastIndex = 0;
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const spec = m[1];
      assert.ok(spec.startsWith('./') || spec.startsWith('../shared/'), `Unexpected relative import '${spec}' in ${rel}`);
    }
    const bareImportRe = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
    let bm;
    while ((bm = bareImportRe.exec(src)) !== null) {
      const spec = bm[1];
      assert.ok(
        spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../shared/'),
        `Third-party import '${spec}' forbidden in ${rel}`
      );
    }
  }
});

test('L0 Static: bundle-size budget ratchet prevents silent desktop/PWA bloat', async () => {
  // Compare fresh outputs with rounded caps close to the measured v3 sizes.
  // user/custom.js ships in readable form, so its cap uses the unminified build.
  const studioStylesBytes = gitLsFiles(['studio/styles/*.css']).reduce(
    (sum, rel) => sum + fs.statSync(path.join(REPO, rel)).size,
    0
  );
  const { buildRemotePwa, buildUserCustomJs, compileStudioCoreIife } = await import('../studio/build.mjs');
  const remoteDist = fs.mkdtempSync(path.join(tmpdir(), 'agy-bundle-budget-'));
  try {
    const [studioIife, user, remote] = await Promise.all([
      compileStudioCoreIife(),
      buildUserCustomJs({ writeToRepo: false }),
      buildRemotePwa({ outDir: remoteDist }),
    ]);
    const { bundleBytesMax } = JSON.parse(readSrc('test/size-baseline.json'));
    const budgets = [
      ['studio-entry IIFE', Buffer.byteLength(studioIife), bundleBytesMax['studio-entry IIFE']],
      ['studio/styles/*.css', studioStylesBytes, bundleBytesMax['studio/styles/*.css']],
      ['user/custom.js', user.bytes, bundleBytesMax['user/custom.js']],
      ['remote/pwa/dist/app.js', remote.files['app.js'], bundleBytesMax['remote/pwa/dist/app.js']],
      ['remote/pwa/dist/styles.css', remote.files['styles.css'], bundleBytesMax['remote/pwa/dist/styles.css']],
    ];
    for (const [name, bytes, cap] of budgets) {
      assert.ok(Number.isInteger(cap) && cap > 0, `Missing positive bundleBytesMax cap for ${name} in test/size-baseline.json`);
      assert.ok(Number.isInteger(bytes) && bytes > 0 && bytes <= cap, `${name} (${bytes} B) exceeds the ${cap} B budget or is empty`);
    }
  } finally {
    fs.rmSync(remoteDist, { recursive: true, force: true });
  }
});
