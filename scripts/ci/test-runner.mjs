#!/usr/bin/env node
/**
 * Unified Dual-OS Tiered Test Runner & Affected-Test Router (`scripts/ci/test-runner.mjs`).
 *
 * Tiers:
 *   - invariants  : test/invariants/*.test.mjs (~1.5s static & architecture laws)
 *   - unit        : test/unit/*.test.mjs       (fast pure in-memory unit tests)
 *   - integration : test/integration/*.test.mjs (child_process / git / HTTP / packRelease)
 *   - all         : invariants + unit + integration
 *
 * Modes:
 *   --tier <invariants|unit|integration|all>
 *   --changed              Select invariants + affected unit/integration tests from git diff
 *   --base <ref>           Git base ref/SHA for --changed (default: merge-base with main or HEAD)
 *   --files <a,b,c>        Explicit changed file list (comma-separated) for --changed
 *   --skip-build           Skip automatic selective npm build
 *   --skip-invariants      Exclude test/invariants/*.test.mjs from execution plan
 *   --dry-run              Print execution plan without running tests
 *   --json                 Emit machine-readable plan JSON (with --dry-run)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_CORE_OUTPUTS } from '../../studio/hook-core/manifest.mjs';
import { isDirectEntryExecution } from '../../core/daemon/env.mjs';

const __filename = fileURLToPath(import.meta.url);
export const REPO_ROOT = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));

export const TEST_TIERS = Object.freeze(['invariants', 'unit', 'integration']);

const HERMETIC_SCRUB_ENV_KEYS = Object.freeze([
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_PROJECT_ID',
  'PLUGIN_DATA',
  'PLUGIN_ROOT',
]);

export const FOUNDATION_PATTERNS = Object.freeze([
  /^package\.json$/,
  /^package-lock\.json$/,
  /^test\/hermetic-preload\.mjs$/,
  /^test\/size-baseline\.json$/,
  /^test\/helpers\//,
  /^scripts\/ci\/test-runner\.mjs$/,
  /^scripts\/ci\/smoke-prebuilt\.mjs$/,
  /^studio\/build\.mjs$/,
  /^studio\/build-hooks\.mjs$/,
  /^studio\/hook-core\//,
  /^studio\/install-manifest\.mjs$/,
  /^core\/shared\//,
  /^studio\/shared\//,
  /^remote\/shared\//,
  /^core\/daemon\/env\.mjs$/,
  /^\.github\/workflows\/ci\.yml$/,
]);

// Aggregator/entrypoint hubs: direct edits fan out normally, but transitive walks from
// leaf modules stop here so changing one leaf service does not explode into every unrelated test.
export const HUB_STOP_FILES = new Set([
  'core/daemon.mjs',
  'core/daemon/rpc/registry.mjs',
  'core/daemon/remote/studio-bridge.mjs',
  'studio/cli.mjs',
  'desktop/entry.mjs',
  'remote/pwa/src/app.mjs',
  'remote/gateway/server.mjs',
]);

export const WINDOWS_CRITICAL_PATTERNS = Object.freeze([
  /^install\.ps1$/,
  /^uninstall\.ps1$/,
  /^install\.mjs$/,
  /^core\/daemon\/win-service\.mjs$/,
  /^core\/daemon\/cdp-bootstrap-win\.mjs$/,
  /^core\/daemon\/env\.mjs$/,
  /^core\/daemon\/services\/update-worker\.mjs$/,
  /^studio\/pack-release\.mjs$/,
  /^scripts\/ci\/smoke-prebuilt\.mjs$/,
  /(?:^|\/)windows\.test\.mjs$/,
  /(?:^|\/)daemon-cdp-and-winservice\.test\.mjs$/,
  /(?:^|\/)install-kit\.test\.mjs$/,
]);

const DOMAIN_FALLBACK_RULES = Object.freeze([
  {
    match: /^(?:user\/custom\.css|studio\/styles\/)/,
    testPattern: /(?:desktop-|dom-kit|ui|studio|sidebar|quota-display|autonomy-profiles)/,
  },
  {
    match: /^desktop\//,
    testPattern: /(?:ui|studio|sidebar|desktop-|dom-kit|step-plan|subagent|autonomy|overview|project-suggestions|quota-display|agy-busy-send-queue|anchors|handoff|lineage|opus-gate|auto-compact|worktrees|maga-codex|codex-live-capsule|remote-|prefs-and-remote)/,
  },
  {
    match: /^studio\/plugin\/maga-opus-gate\//,
    testPattern: /(?:opus-gate|fleet|subagent|plugin-sync-and-pulses|acceptance-and-anticheat|codex-review-and-guards)/,
  },
  {
    match: /^studio\/plugin\/maga-anchors\//,
    testPattern: /(?:anchors|lineage|handoff|fleet|plugin-sync-and-pulses|acceptance-and-anticheat|unified-memory-rules)/,
  },
  {
    match: /^studio\/plugin\/maga-auto-compact\//,
    testPattern: /(?:auto-compact|fleet|host-resilience)/,
  },
  {
    match: /^studio\/plugin\/maga-git-workflow\//,
    testPattern: /(?:git-workflow|git-guardrails|worktrees|daemon-service)/,
  },
  {
    match: /^studio\/plugin\/maga-codex\//,
    testPattern: /(?:maga-codex|codex-review-and-guards|codex-mcp-jobs|codex-app-client)/,
  },
  {
    match: /^studio\/plugin\/maga-fleet\//,
    testPattern: /(?:maga-fleet|fleet|subagent|plugin-sync-and-pulses|acceptance-and-anticheat)/,
  },
  {
    match: /^studio\/plugin\/maga-fast-io\//,
    testPattern: /(?:plugin-sync-and-pulses|install-kit|hooks-lazy-and-parity|studio-update|autonomy-profiles|acceptance-and-anticheat)/,
  },
  {
    match: /^\.agents\/rules\//,
    testPattern: /(?:unified-memory-rules)/,
  },
  {
    match: /^remote\/android\//,
    testPattern: /(?:remote-auth-and-protocol|remote-bridge|prefs-and-remote-settings|remote-workbench|install-kit)/,
  },
  {
    match: /^remote\/pwa\//,
    testPattern: /(?:remote-|codex-pwa|codex-mobile|codex-composer)/,
  },
  {
    match: /^remote\/gateway\//,
    testPattern: /(?:remote-|codex-gateway|codex-files|codex-plans|codex-projects|codex-mobile|security-guards)/,
  },
  {
    match: /^\.githooks\//,
    testPattern: /(?:git-guardrails|acceptance-and-anticheat)/,
  },
  {
    match: /^(?:install\.|uninstall\.|cli\/)/,
    testPattern: /(?:install|daemon-and-install|windows)/,
  },
  {
    match: /^scripts\/ui-e2e\//,
    testPattern: /(?:ui-e2e-runner)/,
  },
]);

function toPosixRel(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function isDocOnlyFile(rel) {
  if (/^(?:docs-site\/|docs\/)/.test(rel)) return true;
  if (
    /\.md$/i.test(rel) &&
    !/^(?:README(?:\.zh-CN)?|INSTALL|CHANGELOG)\.md$/.test(rel) &&
    !rel.startsWith('studio/plugin/') &&
    !rel.startsWith('.agents/rules/')
  ) {
    return true;
  }
  return false;
}

function isSourceCodeFile(rel) {
  return /^(?:core|studio|desktop|remote|user|cli|scripts|\.githooks)\//.test(rel) || /^(?:install|uninstall)\.(?:mjs|sh|ps1)$/.test(rel);
}

/**
 * Recursively discovers test files by tier under `<repoRoot>/test/`.
 */
export function discoverTestFiles(repoRoot = REPO_ROOT, tier = 'all') {
  const testRoot = path.join(repoRoot, 'test');
  if (!fs.existsSync(testRoot)) return [];

  const collectDir = (subRel) => {
    const abs = path.join(repoRoot, subRel);
    if (!fs.existsSync(abs)) return [];
    return fs
      .readdirSync(abs, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.test.mjs'))
      .map((d) => `${subRel}/${d.name}`)
      .sort();
  };

  if (TEST_TIERS.includes(tier)) {
    return collectDir(`test/${tier}`);
  }

  const all = [];
  for (const t of TEST_TIERS) {
    all.push(...collectDir(`test/${t}`));
  }
  // Backwards-compatible fallback for any flat test/*.test.mjs in custom fixture repos
  for (const d of fs.readdirSync(testRoot, { withFileTypes: true })) {
    if (d.isFile() && d.name.endsWith('.test.mjs')) {
      all.push(`test/${d.name}`);
    }
  }
  return [...new Set(all)].sort();
}

function collectJsFiles(repoRoot) {
  const roots = ['core', 'studio', 'remote', 'desktop', 'cli', 'scripts', '.githooks', 'test'];
  const out = [];
  const walk = (absDir, relPrefix) => {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'prebuilt' || entry.name === 'android' || entry.name === '.git') {
        continue;
      }
      const abs = path.join(absDir, entry.name);
      const rel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name) && rel !== 'user/custom.js') {
        out.push(rel);
      }
    }
  };
  for (const r of roots) {
    walk(path.join(repoRoot, r), r);
  }
  for (const top of ['install.mjs']) {
    if (fs.existsSync(path.join(repoRoot, top))) out.push(top);
  }
  return out;
}

const STATIC_IMPORT_RE = /(?:import|export)\s+(?:[^'"`]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
const PATH_JOIN_REPO_RE = /path\.(?:join|resolve)\s*\(\s*(?:REPO|REPO_ROOT)\s*,([^)]+)\)/g;

function extractFileDependencies(repoRoot, relFile, knownFilesSet) {
  const abs = path.join(repoRoot, relFile);
  let src = '';
  try {
    src = fs.readFileSync(abs, 'utf8');
  } catch {
    return [];
  }
  const deps = new Set();
  const baseDir = path.posix.dirname(relFile);

  const addRelative = (spec) => {
    const clean = spec.split(/[?#]/, 1)[0];
    const resolved = path.posix.normalize(path.posix.join(baseDir, clean));
    if (knownFilesSet.has(resolved)) {
      deps.add(resolved);
    } else if (knownFilesSet.has(`${resolved}.mjs`)) {
      deps.add(`${resolved}.mjs`);
    } else if (knownFilesSet.has(`${resolved}.js`)) {
      deps.add(`${resolved}.js`);
    }
  };

  for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      addRelative(m[1]);
    }
  }

  // Catch dynamic pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')) and readFileSync(path.join(REPO, ...))
  PATH_JOIN_REPO_RE.lastIndex = 0;
  let pm;
  while ((pm = PATH_JOIN_REPO_RE.exec(src)) !== null) {
    const segs = [...pm[1].matchAll(/['"]([^'"`$]+)['"]/g)].map((x) => x[1]);
    if (segs.length === 0) continue;
    const candidate = path.posix.normalize(segs.join('/'));
    if (knownFilesSet.has(candidate)) {
      deps.add(candidate);
    }
  }

  return [...deps];
}

/**
 * Builds a reverse dependency map: targetFile -> Set<dependentFile>.
 */
export function buildReverseImportGraph(repoRoot = REPO_ROOT) {
  const allJs = collectJsFiles(repoRoot);
  const knownSet = new Set(allJs);
  const reverse = new Map();

  for (const file of allJs) {
    const deps = extractFileDependencies(repoRoot, file, knownSet);
    for (const dep of deps) {
      let callers = reverse.get(dep);
      if (!callers) {
        callers = new Set();
        reverse.set(dep, callers);
      }
      callers.add(file);
    }
  }
  return { reverse, knownSet };
}

/**
 * Determines which build sub-targets are required for a given changed-file list.
 * Also auto-adds missing gitignored build outputs (`user/custom.js`, `remote/pwa/dist/app.js`)
 * when `repoRoot` is supplied so fresh checkouts/CI runners never hit ENOENT.
 */
export function selectBuildTargets(changedFiles = [], { repoRoot = '' } = {}) {
  const files = changedFiles.map(toPosixRel).filter(Boolean);
  const targets = new Set();
  for (const rel of files) {
    if (
      rel.startsWith('core/shared/') ||
      rel.startsWith('studio/hook-core/') ||
      rel === 'studio/build-hooks.mjs' ||
      rel.startsWith('studio/plugin/')
    ) {
      targets.add('build:hooks');
    }
    if (
      rel.startsWith('desktop/') ||
      rel.startsWith('studio/styles/') ||
      rel.startsWith('studio/shared/') ||
      rel === 'studio/build.mjs' ||
      rel === 'core/runtime.js'
    ) {
      targets.add('build:user');
    }
    if (
      rel.startsWith('remote/pwa/src/') ||
      rel.startsWith('remote/shared/') ||
      rel === 'studio/build.mjs'
    ) {
      targets.add('build:remote');
    }
  }
  if (repoRoot) {
    if (fs.existsSync(path.join(repoRoot, 'studio', 'build-hooks.mjs')) &&
        HOOK_CORE_OUTPUTS.some((rel) => !fs.existsSync(path.join(repoRoot, rel)))) {
      targets.add('build:hooks');
    }
    if (
      fs.existsSync(path.join(repoRoot, 'desktop', 'entry.mjs')) &&
      !fs.existsSync(path.join(repoRoot, 'user', 'custom.js'))
    ) {
      targets.add('build:user');
    }
    if (
      fs.existsSync(path.join(repoRoot, 'remote', 'pwa', 'src', 'app.mjs')) &&
      !fs.existsSync(path.join(repoRoot, 'remote', 'pwa', 'dist', 'app.js'))
    ) {
      targets.add('build:remote');
    }
  }
  return ['build:hooks', 'build:user', 'build:remote'].filter((t) => targets.has(t));
}

/**
 * Computes the minimal safe test execution plan for a set of changed files.
 */
export function planAffectedTests({ repoRoot = REPO_ROOT, changedFiles = [] } = {}) {
  const normalized = [...new Set(changedFiles.map(toPosixRel).filter(Boolean))].sort();
  const invariantFiles = discoverTestFiles(repoRoot, 'invariants');
  const unitFiles = discoverTestFiles(repoRoot, 'unit');
  const integrationFiles = discoverTestFiles(repoRoot, 'integration');
  const allTestFiles = discoverTestFiles(repoRoot, 'all');
  const allTestSet = new Set(allTestFiles);
  const nonInvariantTests = [...unitFiles, ...integrationFiles];

  const winRequired = normalized.some((rel) => WINDOWS_CRITICAL_PATTERNS.some((re) => re.test(rel)));
  const buildTargets = selectBuildTargets(normalized, { repoRoot });

  if (normalized.length === 0) {
    return {
      mode: 'invariants_only',
      escalateReason: null,
      winRequired: false,
      buildTargets: buildTargets.filter((target) => target === 'build:hooks'),
      changedFiles: [],
      invariantFiles,
      matchedFiles: [],
      testFiles: invariantFiles,
    };
  }

  // Foundation changes escalate cleanly to full test suite
  for (const rel of normalized) {
    if (FOUNDATION_PATTERNS.some((re) => re.test(rel))) {
      return {
        mode: 'full',
        escalateReason: `foundation_changed:${rel}`,
        winRequired: true,
        buildTargets: ['build:hooks', 'build:user', 'build:remote'],
        changedFiles: normalized,
        invariantFiles,
        matchedFiles: nonInvariantTests,
        testFiles: allTestFiles,
      };
    }
  }

  // Pure docs changes only need invariants if anything (or skip)
  if (normalized.every(isDocOnlyFile)) {
    return {
      mode: 'invariants_only',
      escalateReason: null,
      winRequired: false,
      buildTargets: buildTargets.filter((target) => target === 'build:hooks'),
      changedFiles: normalized,
      invariantFiles,
      matchedFiles: [],
      testFiles: invariantFiles,
    };
  }

  const { reverse } = buildReverseImportGraph(repoRoot);
  const matched = new Set();

  // 1. Directly edited existing test files
  for (const rel of normalized) {
    if (allTestSet.has(rel)) {
      matched.add(rel);
    }
  }

  // 2. Transitive reverse ESM / dynamic import BFS per changed file
  const graphHitsByFile = new Map();
  for (const rel of normalized) {
    const visited = new Set();
    const queue = [rel];
    let hits = 0;
    while (queue.length > 0) {
      const cur = queue.shift();
      if (visited.has(cur)) continue;
      visited.add(cur);
      const callers = reverse.get(cur);
      if (!callers) continue;
      for (const next of callers) {
        if (allTestSet.has(next)) {
          matched.add(next);
          hits += 1;
          continue;
        }
        // Stop propagating sideways through barrel/entrypoint hubs when reached transitively
        if (HUB_STOP_FILES.has(next)) continue;
        if (!visited.has(next)) {
          queue.push(next);
        }
      }
    }
    graphHitsByFile.set(rel, hits);
  }

  // 3. Domain fallback routing ONLY for non-JS assets (CSS/HTML/sh/ps1/kt/json) or JS files with 0 graph hits
  for (const rel of normalized) {
    const isJsModule = /\.(?:mjs|js)$/.test(rel);
    if (isJsModule && (graphHitsByFile.get(rel) || 0) > 0) continue;
    for (const rule of DOMAIN_FALLBACK_RULES) {
      if (!rule.match.test(rel)) continue;
      for (const tf of nonInvariantTests) {
        if (rule.testPattern.test(path.posix.basename(tf))) {
          matched.add(tf);
        }
      }
    }
  }

  // 4. Safety net: if a production source file changed and matched 0 non-invariant tests, run all unit tests
  const hasProdChange = normalized.some((rel) => isSourceCodeFile(rel) && !rel.startsWith('test/'));
  const matchedNonInvariant = [...matched].filter((f) => !invariantFiles.includes(f)).sort();
  if (hasProdChange && matchedNonInvariant.length === 0) {
    return {
      mode: 'unit_fallback',
      escalateReason: 'unmapped_source_fallback_to_unit',
      winRequired,
      buildTargets,
      changedFiles: normalized,
      invariantFiles,
      matchedFiles: unitFiles,
      testFiles: [...new Set([...invariantFiles, ...unitFiles])].sort(),
    };
  }

  const finalTests = [...new Set([...invariantFiles, ...matchedNonInvariant])].sort();
  return {
    mode: 'affected',
    escalateReason: null,
    winRequired,
    buildTargets,
    changedFiles: normalized,
    invariantFiles,
    matchedFiles: matchedNonInvariant,
    testFiles: finalTests,
  };
}

function readGitLines(repoRoot, args) {
  try {
    const out = execFileSync('git', ['-C', repoRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function detectGitChangedFiles(repoRoot = REPO_ROOT, baseRef = '') {
  const files = new Set();

  let effectiveBase = String(baseRef || '').trim();
  if (!effectiveBase) {
    const curBranch = readGitLines(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])[0] || '';
    if (curBranch === 'dev') {
      const mb = readGitLines(repoRoot, ['merge-base', 'origin/dev', 'HEAD'])[0];
      if (mb && mb !== readGitLines(repoRoot, ['rev-parse', 'HEAD'])[0]) effectiveBase = mb;
    } else if (curBranch && curBranch !== 'main' && curBranch !== 'master') {
      const candidates = ['dev', 'main']
        .map((ref) => readGitLines(repoRoot, ['merge-base', ref, 'HEAD'])[0])
        .filter(Boolean);
      if (candidates.length === 2 && candidates[0] !== candidates[1]) {
        const dist = (sha) => Number(readGitLines(repoRoot, ['rev-list', '--count', `${sha}..HEAD`])[0] || Number.MAX_SAFE_INTEGER);
        effectiveBase = dist(candidates[0]) <= dist(candidates[1]) ? candidates[0] : candidates[1];
      } else if (candidates[0]) {
        effectiveBase = candidates[0];
      }
    }
  }

  if (effectiveBase) {
    for (const f of readGitLines(repoRoot, ['diff', '--name-only', `${effectiveBase}...HEAD`])) {
      files.add(toPosixRel(f));
    }
  }

  // Always include unstaged, staged, and untracked files in local working tree
  for (const f of readGitLines(repoRoot, ['diff', '--name-only'])) files.add(toPosixRel(f));
  for (const f of readGitLines(repoRoot, ['diff', '--name-only', '--cached'])) files.add(toPosixRel(f));
  for (const f of readGitLines(repoRoot, ['ls-files', '--others', '--exclude-standard'])) files.add(toPosixRel(f));

  // If on clean main with no explicit base, inspect the latest commit
  if (files.size === 0 && !effectiveBase) {
    for (const f of readGitLines(repoRoot, ['diff', '--name-only', 'HEAD~1', 'HEAD'])) {
      files.add(toPosixRel(f));
    }
  }

  return [...files].filter(Boolean).sort();
}

function runBuildTarget(repoRoot, targetName) {
  // Invoke Node directly (process.execPath) instead of spawning npm.cmd so Node 22 on win32
  // never hits CVE-2024-27980 EINVAL on batch files and skips npm CLI startup overhead.
  let args = null;
  if (targetName === 'build:hooks') {
    args = [path.join(repoRoot, 'studio', 'build-hooks.mjs')];
  } else if (targetName === 'build:user') {
    args = ['-e', "import('./studio/build.mjs').then(m => m.buildUserCustomJs())"];
  } else if (targetName === 'build:remote') {
    args = ['-e', "import('./studio/build.mjs').then(m => m.buildRemotePwa())"];
  } else {
    throw new Error(`Unknown build target: ${targetName}`);
  }
  const res = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return res.status ?? 1;
}

// Longest-processing-time-first priority order so slow integration/unit suites launch at t=0
// instead of creating a long serial tail at the end of parallel `node --test` runs.
const SLOW_TEST_PRIORITY = Object.freeze([
  'test/integration/dev-land.test.mjs',
  'test/integration/worktrees.test.mjs',
  'test/integration/maga-codex-exec.test.mjs',
  'test/integration/codex-review-and-guards.test.mjs',
  'test/integration/git-guardrails.test.mjs',
  'test/integration/install-kit.test.mjs',
  'test/integration/opus-gate.test.mjs',
  'test/integration/git-workflow.test.mjs',
  'test/integration/maga-codex.test.mjs',
  'test/integration/daemon-and-install-lifecycle.test.mjs',
  'test/integration/codex-mcp-jobs.test.mjs',
  'test/integration/remote-bridge-and-gateway.test.mjs',
  'test/integration/host-resilience.test.mjs',
  'test/integration/core-shared.test.mjs',
  'test/integration/codex-gateway.test.mjs',
  'test/integration/daemon-core-concurrency.test.mjs',
  'test/integration/probe-live.test.mjs',
  'test/integration/studio-update.test.mjs',
  'test/unit/ui.test.mjs',
  'test/unit/desktop-overview-and-quota.test.mjs',
  'test/unit/codex-mobile-sync.test.mjs',
  'test/unit/sidebar-overview-stream.test.mjs',
  'test/unit/remote-snapshot-and-reconcile.test.mjs',
  'test/unit/desktop-projects-and-pinned.test.mjs',
  'test/unit/project-hub-m2-inbox.test.mjs',
  'test/unit/project-hub-w2-integration.test.mjs',
]);
const SLOW_TEST_RANK = new Map(SLOW_TEST_PRIORITY.map((rel, idx) => [rel, idx]));

export function orderTestFilesForExecution(testFiles) {
  if (!Array.isArray(testFiles) || testFiles.length <= 1) return testFiles || [];
  return [...testFiles].sort((a, b) => {
    const ra = SLOW_TEST_RANK.has(a) ? SLOW_TEST_RANK.get(a) : Number.MAX_SAFE_INTEGER;
    const rb = SLOW_TEST_RANK.has(b) ? SLOW_TEST_RANK.get(b) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

function runNodeTests(repoRoot, testFiles) {
  if (!testFiles || testFiles.length === 0) return 0;
  const orderedFiles = orderTestFilesForExecution(testFiles);
  const childEnv = { ...process.env };
  for (const key of HERMETIC_SCRUB_ENV_KEYS) {
    delete childEnv[key];
  }
  const preloadAbs = path.join(repoRoot, 'test', 'hermetic-preload.mjs');
  const preloadArg = fs.existsSync(preloadAbs) ? ['--import', './test/hermetic-preload.mjs'] : [];
  const res = spawnSync(process.execPath, [...preloadArg, '--test', ...orderedFiles], {
    cwd: repoRoot,
    env: childEnv,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return res.status ?? 1;
}

export function parseCliArgs(argv) {
  const opts = {
    tier: '',
    changed: false,
    base: '',
    files: [],
    skipBuild: false,
    dryRun: false,
    json: false,
  };
  Object.defineProperty(opts, 'skipInvariants', {
    value: false,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--tier' && argv[i + 1]) opts.tier = String(argv[++i]).trim();
    else if (a === '--changed') opts.changed = true;
    else if (a === '--base' && argv[i + 1]) opts.base = String(argv[++i]).trim();
    else if (a === '--files' && argv[i + 1]) {
      opts.files = String(argv[++i])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === '--skip-build') opts.skipBuild = true;
    else if (a === '--skip-invariants') {
      Object.defineProperty(opts, 'skipInvariants', {
        value: true,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    } else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
  }
  if (!opts.changed && !opts.tier) opts.tier = 'all';
  return opts;
}

export function buildExecutionPlan(opts, repoRoot = REPO_ROOT) {
  let plan;

  if (opts.changed) {
    const changedFiles = opts.files?.length > 0 ? opts.files : detectGitChangedFiles(repoRoot, opts.base);
    plan = planAffectedTests({ repoRoot, changedFiles });
  } else {
    const tier = opts.tier || 'all';
    const testFiles = discoverTestFiles(repoRoot, tier);
    const buildTargets =
      tier === 'integration' || tier === 'all'
        ? ['build:hooks', 'build:user', 'build:remote']
        : tier === 'unit'
          ? ['build:hooks', 'build:user']
          : ['build:hooks'];
    plan = {
      mode: `tier:${tier}`,
      escalateReason: null,
      winRequired: tier === 'all',
      buildTargets,
      changedFiles: [],
      invariantFiles: tier === 'invariants' ? testFiles : [],
      matchedFiles: testFiles,
      testFiles,
    };
  }

  if (opts.skipInvariants) {
    const isInvariantFile = (rel) => /^test\/invariants\/[^/]+\.test\.mjs$/.test(toPosixRel(rel));
    plan = {
      ...plan,
      invariantFiles: [],
      matchedFiles: (plan.matchedFiles || []).filter((f) => !isInvariantFile(f)),
      testFiles: (plan.testFiles || []).filter((f) => !isInvariantFile(f)),
    };
  }

  return plan;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const plan = buildExecutionPlan(opts, REPO_ROOT);

  if (opts.dryRun) {
    if (opts.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(`[test-runner] mode=${plan.mode} files=${plan.testFiles.length} build=[${plan.buildTargets.join(', ')}]${plan.escalateReason ? ` reason=${plan.escalateReason}` : ''}`);
      for (const f of plan.testFiles) console.log(`  - ${f}`);
    }
    return;
  }

  if (!opts.skipBuild && plan.buildTargets.length > 0) {
    for (const target of plan.buildTargets) {
      const code = runBuildTarget(REPO_ROOT, target);
      if (code !== 0) process.exit(code);
    }
  }

  console.error(
    `[test-runner] mode=${plan.mode} running ${plan.testFiles.length} test file(s)` +
      (plan.escalateReason ? ` (${plan.escalateReason})` : '')
  );
  const exitCode = runNodeTests(REPO_ROOT, plan.testFiles);
  process.exit(exitCode);
}

if (isDirectEntryExecution(import.meta.url)) {
  main();
}
