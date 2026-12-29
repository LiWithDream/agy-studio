import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { build, transformSync } from 'esbuild';
import { STYLE_FILES, composeStudioUserFiles, stripCssComments } from '../../studio/build.mjs';
import { HOOK_CORE_OUTPUTS } from '../../studio/hook-core/manifest.mjs';
import { buildHookCore } from '../../studio/build-hooks.mjs';
import * as protocol from '../../remote/shared/protocol.mjs';
import { STATE_REGISTRY } from '../../core/daemon/services/state-gc.mjs';
import { ACTIVE_ANCHOR_STATE_NAMES } from '../../core/shared/boundary-compiler.mjs';
import {
  COMPAT_SHIMS,
  RPC_CONTRACT,
} from '../../studio/shared/rpc-contract.mjs';
import { REPO, gitLsFiles, readSrc } from '../helpers/repo.mjs';

test('compiled anchor state remains active across startup GC', () => {
  for (const name of ACTIVE_ANCHOR_STATE_NAMES) {
    assert.equal(STATE_REGISTRY.find(entry => entry.name === name)?.status, 'active', name);
  }
});

const baseline = JSON.parse(readSrc('test/size-baseline.json'));
const pluginRoot = 'studio/plugin/';
const protocolPath = 'remote/shared/protocol.mjs';
const prefsPath = 'studio/shared/prefs-schema.mjs';
const contractModules = new Set([protocolPath, prefsPath, 'studio/shared/rpc-contract.mjs']);
const tracked = gitLsFiles();
const runtimeSources = gitLsFiles(['--cached', '--others', '--exclude-standard', 'core', 'studio', 'desktop', 'remote'])
  .filter((file) => /\.[cm]?js$/.test(file) && existsSync(path.join(REPO, file)))
  .sort();
// Direct node --test invocations can start with a clean source checkout.
if (HOOK_CORE_OUTPUTS.some((rel) => !existsSync(path.join(REPO, rel)))) await buildHookCore();
const pluginFiles = [...new Set([
  ...gitLsFiles(['--cached', '--others', '--exclude-standard', pluginRoot]),
  ...HOOK_CORE_OUTPUTS,
])];
const pluginModules = pluginFiles.filter((file) => file.endsWith('.mjs'));
const appSources = runtimeSources.filter((file) => !file.startsWith(pluginRoot));
const daemonSource = /^core\/daemon\//;
const browserSource = /^(?:desktop|remote\/pwa\/src)\//;
const htmlApi = /(?:\?\.|\.)\s*(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\[\s*"(?:innerHTML|outerHTML|insertAdjacentHTML)"\s*\]|\bdocument\s*(?:\?\.|\.)\s*write\b|\bdocument\s*(?:\?\.)?\[\s*"write"\s*\]/g;
const normalizedSources = new Map();

function normalizedCode(file) {
  if (!normalizedSources.has(file)) {
    // Parse before scanning so comments cannot create matches or hide syntax.
    const { code } = transformSync(readSrc(file), {
      sourcefile: file,
      legalComments: 'none',
      supported: { 'template-literal': false },
    });
    normalizedSources.set(file, code);
  }
  return normalizedSources.get(file);
}

function withoutStringContents(code, keep = () => false) {
  // esbuild emits double-quoted strings and lowers template expressions to ordinary JS.
  return code.replace(/"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'/g, (literal, index) =>
    keep(literal, index) ? literal : '""');
}

function relativeTarget(file, specifier) {
  if (!/^\.{1,2}\//.test(specifier)) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier.split(/[?#]/, 1)[0]));
}

async function collectImportEdges() {
  const edges = [];
  await build({
    absWorkingDir: REPO,
    entryPoints: [...new Set([...appSources, ...pluginModules])],
    outdir: '.architecture-check',
    bundle: true,
    treeShaking: false,
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'architecture-imports',
      setup(context) {
        context.onResolve({ filter: /.*/ }, ({ importer, path: specifier, kind }) => {
          if (kind === 'entry-point') return;
          const file = path.relative(REPO, importer).split(path.sep).join('/');
          edges.push({ file, specifier, target: relativeTarget(file, specifier) });
          return { path: specifier, external: true };
        });
      },
    }],
  });
  return edges;
}

let importEdges;
const imports = () => importEdges ??= collectImportEdges();

function assertImportRules(edges, permits) {
  const violations = edges.filter((edge) => !permits(edge));
  assert.deepEqual(violations.map(({ file, specifier }) => `${file} -> ${specifier}`), []);
}

function countLines(file) {
  return readSrc(file).replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
}

function repoFiles(prefixes, extensions) {
  return tracked.filter((file) => prefixes.some((prefix) => file.startsWith(prefix)) && extensions.test(file));
}

test('Law 1: application code cannot import installed plugin code', async () => {
  assertImportRules((await imports()).filter(({ file }) => !file.startsWith(pluginRoot)), ({ specifier, target }) =>
    !target?.startsWith(pluginRoot) && !/(?:^|\/)studio\/plugin\/|\.\.\/plugin\//.test(specifier));
});

test('Law 2: plugins stay self-contained and every manifest bundle is fresh and LF-normalized', async () => {
  assertImportRules((await imports()).filter(({ file }) => file.startsWith(pluginRoot)), ({ file, specifier, target }) => {
    const plugin = file.split('/')[2];
    return specifier.startsWith('node:') || target?.startsWith(`${pluginRoot}${plugin}/`);
  });
  const built = await buildHookCore({ check: true });
  const generated = readdirSync(path.join(REPO, pluginRoot), { recursive: true })
    .filter((file) => file.endsWith('.gen.mjs'))
    .map((file) => pluginRoot + file.split(path.sep).join('/'));
  assert.equal(built.length, 8);
  assert.deepEqual(built, HOOK_CORE_OUTPUTS);
  assert.deepEqual(generated.sort(), [...HOOK_CORE_OUTPUTS].sort());
  assert.deepEqual(tracked.filter((file) => file.endsWith('.gen.mjs')), [], 'Hook bundles must remain untracked');
  for (const file of generated) assert.doesNotMatch(readSrc(file), /\r/, file);
});

test('Law 3: all tracked plugin content stays domain-neutral', () => {
  const denied = /srun|sbatch|latexmk|冒烟|wt:new|prefs-bundle|cdp-attach|kernel\.mjs|Developer\/MAGA|core model\/eval/gi;
  const violations = pluginFiles.flatMap((file) => {
    const text = readSrc(file);
    // The neutral identifier isRunCmd contains the scheduler name across a case boundary.
    const content = file === 'studio/plugin/maga-opus-gate/hooks/lib/escalation.mjs'
      ? text.replace(/\bisRunCmd\b/g, '')
      : text;
    return [...content.matchAll(denied)].map(([match]) => `${file}: ${match}`);
  });
  assert.deepEqual(violations, []);
});

test('Law 4: protocol, preference, RPC bridge and transcript definitions stay canonical', () => {
  const definitionRoots = /^(?:core|studio|desktop|remote\/(?:gateway|pwa\/src|shared))\//;
  const names = {
    MAX_MEDIA_ITEMS: protocolPath,
    SILENT_RESUME_SENTINEL: protocolPath,
    isSafeNonTurboPreset: protocolPath,
    DEFAULT_STUDIO_PREFS: prefsPath,
  };
  const definitions = Object.fromEntries(Object.keys(names).map((name) => [name, []]));
  const rpcFiles = [];
  const transcriptFiles = [];
  for (const file of runtimeSources) {
    const code = normalizedCode(file);
    if (definitionRoots.test(file) || /\bDEFAULT_STUDIO_PREFS\b/.test(code)) {
      const codeOnly = withoutStringContents(code);
      for (const name of Object.keys(names)) {
        if (name !== 'DEFAULT_STUDIO_PREFS' && !definitionRoots.test(file)) continue;
        const matches = [...codeOnly.matchAll(new RegExp(`\\b(?:const|let|var|function\\s*\\*?)\\s+${name}\\b`, 'g'))];
        definitions[name].push(...matches.map(() => file));
      }
    }
    if (/\b__agProjectCall\b/.test(code)) rpcFiles.push(file);
    if ((daemonSource.test(file) || file === 'core/shared/transcript.mjs') && /["']transcript_full\.jsonl["']/.test(code)) {
      transcriptFiles.push(file);
    }
  }
  for (const [name, owner] of Object.entries(names)) assert.deepEqual(definitions[name], [owner], name);
  assert.deepEqual(rpcFiles, ['core/runtime.js', 'studio/shared/rpc-client.mjs']);
  assert.deepEqual(transcriptFiles, ['core/shared/transcript.mjs']);
});

test('Law 4: Android wire literals match the shared protocol', () => {
  const kotlin = repoFiles(['remote/android/'], /\.kt$/);
  const wireVersions = kotlin.flatMap((file) => [...readSrc(file).matchAll(/"(maga-remote\/[^"\s:$]+)/g)].map((match) => match[1]));
  assert.ok(wireVersions.length >= 2, 'Expected the native handshake and signature protocol versions');
  assert.deepEqual([...new Set(wireVersions)], [protocol.PROTOCOL_VERSION]);
  for (const file of kotlin) {
    for (const [, name, value] of readSrc(file).matchAll(/\bval\s+(MAX_MEDIA_ITEMS|MAX_MEDIA_B64_ITEM|MAX_MEDIA_B64_TOTAL)\s*(?::\s*Int)?\s*=\s*([\d_]+)/g)) {
      assert.equal(Number(value.replaceAll('_', '')), protocol[name], `${file}: ${name}`);
    }
  }
  // Android's UA tag is supplied by the build configuration and is not a wire constant.
});

test('Law 5: unified desktop and PWA use Pure-DOM without a runtime hook registry', () => {
  const pureDom = runtimeSources.filter((file) => browserSource.test(file) ||
    ['desktop/entry.mjs', 'core/runtime.js', 'studio/shared/dom-kit.mjs'].includes(file));
  const htmlAccesses = (file) => {
    const code = normalizedCode(file);
    // Preserve a quoted property used in bracket notation while ignoring HTML text strings.
    const masked = withoutStringContents(code, (_, index) => /\[ *$/.test(code.slice(Math.max(0, index - 8), index)));
    return [...masked.matchAll(htmlApi)].map((match) => masked.slice(match.index + match[0].length).trimStart());
  };
  assert.equal(baseline.userInnerHtmlMax, 0);
  assert.equal(baseline.runtimeHooksMax, 0);
  for (const file of pureDom) {
    assert.equal(htmlAccesses(file).length, 0, file);
    if (file.startsWith('desktop/')) assert.doesNotMatch(normalizedCode(file), /\bnew\s+Function\s*\(|!\s*important/i, file);
    assert.doesNotMatch(normalizedCode(file), /\b(?:RUNTIME_HOOK_KEYS|__agClaudeUxBridge|__agClaudeUxKernelHooks)\b|\brt\??\.hooks\b/, file);
  }
  assert.doesNotMatch(normalizedCode('core/runtime.js'), /\b(?:Function|eval)\s*\(/);
});

test('Law 6: dependency direction and thin gate orchestrator', async () => {
  const edges = await imports();
  assertImportRules(edges.filter(({ file }) => contractModules.has(file)), ({ target }) => contractModules.has(target));
  assertImportRules(edges.filter(({ file }) => /^core\/shared\/[^/]+\.mjs$/.test(file)), ({ specifier, target }) =>
    specifier.startsWith('node:') || /^(?:core|studio|remote)\/shared\//.test(target ?? ''));
  assertImportRules(edges.filter(({ file }) => browserSource.test(file)), ({ specifier, target }) =>
    !specifier.startsWith('node:') && !daemonSource.test(target ?? '') && target !== 'core/daemon.mjs' && !target?.startsWith(pluginRoot));
  const gate = 'studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
  assert.ok(countLines(gate) <= 250, `${gate} must stay at or below 250 lines`);
});

test('Law 7: use z-index tokens and confine desktop !important to tagged host overrides', () => {
  const overrides = 'studio/styles/host-overrides.css';
  // Include newly authored styles even before they reach the Git index.
  const studioStyles = readdirSync(path.join(REPO, 'studio/styles'))
    .filter((file) => file.endsWith('.css'))
    .map((file) => 'studio/styles/' + file);
  assert.equal(STYLE_FILES.at(-1), path.basename(overrides));
  assert.ok(studioStyles.includes(overrides));
  const important = /!\s*important\b/gi;
  const validZValue =
    /^(?:auto|inherit|initial|unset|revert|-\d+|[+]?[0-5]|var\(\s*--agy-z-[a-z0-9-]+(?:\s*,\s*(?:[+-]?\d+|var\(\s*--agy-z-[a-z0-9-]+\s*\)))?\s*\))$/i;
  let studioBytes = 0;
  for (const file of ['core/base.css', 'user/custom.css', ...studioStyles]) {
    const source = readSrc(file);
    if (file.startsWith('studio/styles/')) studioBytes += Buffer.byteLength(source);
    assert.doesNotMatch(source, /:has\(|100dvh/i, file);
    const css = stripCssComments(source);
    if (file !== overrides) {
      assert.doesNotMatch(css, important, file + ' must use normal cascade priority');
    }
    if (file === 'studio/styles/00-tokens.css') continue;
    const declarations = css.matchAll(/(?:^|[;{])\s*z-index\s*:\s*([^;}!]+?)(?:\s*!\s*important)?\s*(?=[;}]|$)/gi);
    for (const [, rawValue] of declarations) {
      const value = rawValue.trim();
      assert.match(value, validZValue, `${file}: disallowed z-index '${value}' (use 0-5 or var(--agy-z-*))`);
    }
  }
  assert.ok(studioBytes <= baseline.bundleBytesMax['studio/styles/*.css'], studioBytes + ' studio CSS bytes');

  // Preserve only standalone reason comments. A tag cannot carry over a closing brace.
  const tag = /^\/\* host: (?:tailwind-important|jetbox|inline) \*\/$/;
  const rules = readSrc(overrides).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\//g,
    (token) => tag.test(token) ? token : ' ');
  const count = (stripCssComments(rules).match(important) ?? []).length;
  assert.ok(count <= baseline.cssImportantMax, count + ' host overrides exceed ' + baseline.cssImportantMax);
  let tagged = 0;
  for (const [, header, body] of rules.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const declarations = (stripCssComments(body).match(important) ?? []).length;
    if (!declarations) continue;
    assert.ok(header.trimStart().startsWith('/* host: '), 'Missing host reason before ' + header.trim());
    tagged += declarations;
  }
  assert.equal(tagged, count, 'Every important declaration must belong to a tagged rule');
});

test('Law 7: composed desktop CSS retains tooltip states and host surfaces before the readiness marker', async () => {
  const { cssText } = await composeStudioUserFiles();
  const start = cssText.indexOf('/* --- studio/styles/host-overrides.css --- */');
  const ready = cssText.indexOf('--ag-studio-css-ready: 1;');
  assert.ok(start > 0 && ready > start);
  const controls = cssText.slice(0, start);
  const host = cssText.slice(start, ready);
  assert.match(controls, /#ag-live-metrics-tooltip\[data-ag-ux-tt="1"\]:not\(\[data-visible="1"\]\)\s*\{[^}]*opacity: 0;[^}]*visibility: hidden;/);
  assert.match(controls, /#ag-live-metrics-tooltip\[data-ag-ux-tt="1"\]\[data-visible="1"\]\s*\{[^}]*opacity: 1;[^}]*visibility: visible;/);
  assert.match(controls, /html\[data-agy-perf="lite"\] \.ag-run-bg-dot::after\s*\{[^}]*animation: none;/);
  assert.match(host, /body:not\(\[data-has-browser-hole="true"\]\):not\(\[data-has-drawer-browser-hole="true"\]\)\s*\{[^}]*background-color: var\(--background\) !important;/);
  assert.match(host, /html\[data-agy-accent\][^{]*\{[^}]*--primary-foreground: var\(--agy-accent-fg, #FFFFFF\) !important;/);
  assert.match(host, /html\[data-agy-wallpaper="on"\][^{]*\.bg-sidebar:not\(\[data-has-browser-hole="true"\]\)\s*\{[^}]*background-color: var\(--agy-wp-sidebar\) !important;/);
  assert.match(host, /html\[data-agy-wallpaper="on"\][^{]*\.bg-sidebar \.bg-sidebar[^{]*\{[^}]*background-color: transparent !important;[^}]*backdrop-filter: none;/);
  assert.match(host, /html\[data-agy-wallpaper="on"\][^{]*\.bg-sidebar[^{]*sticky[^{]*\{[^}]*background-color: var\(--agy-wp-sidebar-sticky\) !important;/);
});

test('Plugin hooks.json schema stays valid for tool and non-tool lifecycle events', () => {
  const hookFiles = gitLsFiles(['--cached', '--others', '--exclude-standard', 'studio/plugin'])
    .filter((file) => /^studio\/plugin\/[^/]+\/hooks\.json$/.test(file) && existsSync(path.join(REPO, file)))
    .sort();
  assert.ok(hookFiles.length >= 4, `Expected >=4 plugin hooks.json manifests, got ${hookFiles.length}`);
  const toolEvents = new Set(['PreToolUse', 'PostToolUse']);
  const nonToolEvents = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
  const isCommandHandler = (h) =>
    Boolean(h && typeof h === 'object' && !Array.isArray(h) && h.type === 'command' && typeof h.command === 'string' && h.command.trim().length > 0);
  for (const file of hookFiles) {
    const pluginName = file.split('/')[2];
    const parsed = JSON.parse(readSrc(file));
    assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${file}: root must be an object`);
    const rootEntries = Object.entries(parsed);
    assert.ok(rootEntries.length > 0, `${file}: must define at least one plugin key`);
    for (const [key, events] of rootEntries) {
      assert.equal(key, pluginName, `${file}: top-level key '${key}' must match plugin directory '${pluginName}'`);
      assert.ok(events && typeof events === 'object' && !Array.isArray(events), `${file}: events map must be an object`);
      for (const [eventName, handlers] of Object.entries(events)) {
        assert.ok(toolEvents.has(eventName) || nonToolEvents.has(eventName), `${file}: unknown hook event '${eventName}'`);
        assert.ok(Array.isArray(handlers) && handlers.length > 0, `${file}.${eventName}: must be a non-empty array`);
        if (toolEvents.has(eventName)) {
          for (const [idx, entry] of handlers.entries()) {
            const loc = `${file}.${eventName}[${idx}]`;
            assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry), `${loc}: must be an object`);
            assert.ok(typeof entry.matcher === 'string' && entry.matcher.trim().length > 0, `${loc}: matcher must be a non-empty string`);
            assert.ok(Array.isArray(entry.hooks) && entry.hooks.length > 0, `${loc}: hooks must be a non-empty array`);
            for (const [hIdx, h] of entry.hooks.entries()) {
              assert.ok(isCommandHandler(h), `${loc}.hooks[${hIdx}]: must be { type: 'command', command: string }`);
            }
          }
        } else {
          for (const [idx, entry] of handlers.entries()) {
            const loc = `${file}.${eventName}[${idx}]`;
            assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry), `${loc}: must be an object`);
            assert.equal('hooks' in entry, false, `${loc}: non-tool event must be flat without a nested hooks array wrapper`);
            assert.ok(isCommandHandler(entry), `${loc}: must be flat { type: 'command', command: string }`);
          }
        }
      }
    }
  }
});

test('One daemon tree, one desktop tree and zero legacy imports', async () => {
  assert.equal(existsSync(path.join(REPO, 'studio', 'daemon')), false);
  assert.equal(baseline.daemonCrossImportEdgeMax, 0);
  for (const old of ['user/src', 'studio/core', 'studio/modules', 'studio/entry.mjs']) {
    assert.equal(existsSync(path.join(REPO, old)), false, old);
  }
  const legacy = (file) => /^(?:studio\/(?:daemon|core|modules)\/|studio\/entry\.mjs$|user\/src\/)/.test(file ?? '');
  assertImportRules(await imports(), ({ file, target }) => !legacy(file) && !legacy(target));
  const files = repoFiles(['user/src/'], /\.mjs$/);
  const lines = files.reduce((total, file) => total + countLines(file), 0);
  assert.ok(files.length <= baseline.legacyUserSrcFilesMax, files.length + ' legacy user files exceed budget');
  assert.ok(lines <= baseline.legacyUserSrcLinesMax, lines + ' legacy user lines exceed budget');
});

test('Tracked authored ESM stays below size-baseline defaultMaxLines', () => {
  // Existing large tests and vendored snapshots are capped individually in the size baseline.
  const maxLines = baseline.defaultMaxLines;
  assert.ok(Number.isInteger(maxLines) && maxLines > 0, 'size-baseline.json must set positive defaultMaxLines');
  const exceptions = new Map(Object.entries(baseline.authoredMjsLineExceptions));
  for (const file of [...new Set([...tracked, ...runtimeSources])].filter((entry) => entry.endsWith('.mjs') && !entry.endsWith('.gen.mjs') && existsSync(path.join(REPO, entry)))) {
    const lines = countLines(file);
    if (exceptions.has(file)) {
      assert.ok(lines >= maxLines, `Remove the line exception for ${file}`);
      assert.ok(lines <= exceptions.get(file), `${file}: ${lines} lines > ${exceptions.get(file)}`);
      exceptions.delete(file);
    } else {
      assert.ok(lines < maxLines, `${file}: ${lines} lines must stay below ${maxLines}`);
    }
  }
  assert.deepEqual([...exceptions.keys()], [], 'Remove stale line exceptions');
});

test('Compat-Expiry Invariant: every compatibility shim declares a future SemVer removal target', () => {
  const pkgVersion = String(JSON.parse(readSrc('package.json')).version || '').trim();
  const baseRe = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  const strictRe = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  const parseTuple = (raw, re, label) => {
    const match = re.exec(String(raw || '').trim());
    assert.ok(match, `${label}: invalid SemVer '${raw}'`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const compareTuple = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);

  const currentTuple = parseTuple(pkgVersion, baseRe, 'package.json version');
  assert.ok(Array.isArray(COMPAT_SHIMS), 'COMPAT_SHIMS must be an array');
  const seenIds = new Set();
  for (const shim of COMPAT_SHIMS) {
    assert.ok(shim && typeof shim === 'object', 'COMPAT_SHIMS entry must be an object');
    assert.ok(typeof shim.id === 'string' && shim.id.trim().length > 0, 'COMPAT_SHIMS entry must declare non-empty id');
    assert.equal(seenIds.has(shim.id), false, `Duplicate COMPAT_SHIMS id: ${shim.id}`);
    seenIds.add(shim.id);
    assert.ok(typeof shim.note === 'string' && shim.note.trim().length > 0, `${shim.id}: missing non-empty note`);
    assert.ok(Array.isArray(shim.locations) && shim.locations.length > 0, `${shim.id}: missing locations`);
    for (const loc of shim.locations) {
      assert.ok(existsSync(path.join(REPO, loc)), `${shim.id}: declared location does not exist: ${loc}`);
    }
    const removeTuple = parseTuple(shim.removeIn, strictRe, `${shim.id}.removeIn`);
    assert.ok(
      compareTuple(removeTuple, currentTuple) > 0,
      `Compat shim '${shim.id}' expired (removeIn=${shim.removeIn} <= package.json=${pkgVersion}). Delete the shim in [${shim.locations.join(', ')}] and remove its COMPAT_SHIMS entry.`
    );
  }

  assert.deepEqual(COMPAT_SHIMS, []);
  for (const [name, spec] of Object.entries(RPC_CONTRACT)) {
    assert.deepEqual(Object.keys(spec), ['timeoutMs'], name);
  }

  assert.ok(Array.isArray(STATE_REGISTRY), 'STATE_REGISTRY must be an array');
  for (const entry of STATE_REGISTRY) {
    if (!entry || typeof entry !== 'object' || !('removeIn' in entry) || entry.removeIn === undefined) continue;
    const removeTuple = parseTuple(entry.removeIn, strictRe, `STATE_REGISTRY[${entry.name}].removeIn`);
    assert.ok(
      compareTuple(removeTuple, currentTuple) > 0,
      `Transitional STATE_REGISTRY entry '${entry.name}' expired (removeIn=${entry.removeIn} <= package.json=${pkgVersion}). Retire or remove it in core/daemon/services/state-gc.mjs (${entry.owner}).`
    );
  }
});

test('Law 8: Test tier purity (3-tier layout, pure in-memory unit tier, and clean domain naming)', () => {
  const allTests = gitLsFiles(['--cached', '--others', '--exclude-standard', 'test'])
    .filter((file) => file.endsWith('.test.mjs') && existsSync(path.join(REPO, file)))
    .sort();
  for (const tier of ['test/invariants/', 'test/unit/', 'test/integration/']) {
    assert.ok(allTests.some((file) => file.startsWith(tier)), `Expected at least one test file under ${tier}`);
  }

  const validTierRe = /^test\/(?:invariants|unit|integration)\/[^/]+\.test\.mjs$/;
  const forbiddenDebtNameRe =
    /(?:^|[-_])(?:phase\d+|pr\d+|v\d+|hardening|coverage(?:-gaps)?|regressions|consolidation|evolution|migration|reform|upgrade)(?:[-_.]|$)/i;
  const unitForbiddenImportRe =
    /from\s+['"]node:(?:child_process|http|https|net)['"]|\b(?:packRelease|smoke-prebuilt)\b/;

  const stragglers = [];
  const badNames = [];
  const impureUnits = [];

  for (const file of allTests) {
    if (!validTierRe.test(file)) {
      stragglers.push(file);
    }
    const base = path.posix.basename(file, '.test.mjs');
    if (forbiddenDebtNameRe.test(base)) {
      badNames.push(file);
    }
    if (file.startsWith('test/unit/')) {
      const code = normalizedCode(file);
      if (unitForbiddenImportRe.test(code)) {
        impureUnits.push(file);
      }
    }
  }

  assert.deepEqual(stragglers, [], `All *.test.mjs must live in test/{invariants,unit,integration}/: ${stragglers.join(', ')}`);
  assert.deepEqual(
    badNames,
    [],
    `Chronicle/coverage-chase test filenames forbidden (use domain names instead): ${badNames.join(', ')}`
  );
  assert.deepEqual(
    impureUnits,
    [],
    `test/unit/ files must stay pure in-memory (move child_process/http/net/packRelease tests to test/integration/): ${impureUnits.join(', ')}`
  );
});

test('AC-W0-3: the unified desktop stays within the reduced source and delivery budgets', async () => {
  assert.ok(Number.isInteger(baseline.legacyUserSrcLinesMax) && baseline.legacyUserSrcLinesMax === 0);
  assert.ok(Number.isInteger(baseline.legacyUserSrcFilesMax) && baseline.legacyUserSrcFilesMax === 0);
  const desktop = runtimeSources.filter(file => file.startsWith('desktop/'));
  assert.ok(desktop.includes('desktop/entry.mjs'));
  const lines = desktop.map(file => {
    const count = countLines(file);
    assert.ok(count < 1000, file + ' exceeds the desktop module budget');
    return count;
  });
  assert.ok(lines.reduce((sum, n) => sum + n, 0) <= 38500);
  const cap = baseline.bundleBytesMax['user/custom.js'];
  assert.ok(Number.isInteger(cap) && cap < 1_220_000);
  assert.equal(baseline.bundleBytesMax['studio-entry IIFE'], undefined);

  const { buildUserCustomJs } = await import('../../studio/build.mjs');
  const built = await buildUserCustomJs({ writeToRepo: false, allowPrebuilt: false });
  assert.ok(built.bytes > 100000 && built.bytes <= cap, 'Unified desktop bytes: ' + built.bytes);
  assert.ok(built.code.includes('window.__agyStudio=Object.freeze('));
  assert.equal(/__agClaudeUxBridge|__agClaudeUxKernelHooks|RUNTIME_HOOK_KEYS|new\s+Function\s*\(/.test(built.code), false);
});
