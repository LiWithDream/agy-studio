import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { build, transformSync } from 'esbuild';
import { buildHookCore } from '../studio/build-hooks.mjs';
import * as protocol from '../remote/shared/protocol.mjs';
import { STATE_REGISTRY } from '../studio/daemon/state-gc.mjs';
import {
  COMPAT_SHIMS,
  RPC_CONTRACT,
  RPC_LEGACY_ALIAS_REMOVE_IN,
} from '../studio/shared/rpc-contract.mjs';
import { RUNTIME_HOOK_KEYS } from '../user/src/core/runtime-ctx.mjs';
import { REPO, gitLsFiles, readSrc } from './helpers/repo.mjs';

const baseline = JSON.parse(readSrc('test/size-baseline.json'));
const pluginRoot = 'studio/plugin/';
const protocolPath = 'remote/shared/protocol.mjs';
const prefsPath = 'studio/shared/prefs-schema.mjs';
const contractModules = new Set([protocolPath, prefsPath, 'studio/shared/rpc-contract.mjs']);
const tracked = gitLsFiles();
const runtimeSources = gitLsFiles(['--cached', '--others', '--exclude-standard', 'core', 'studio', 'user/src', 'remote'])
  .filter((file) => /\.[cm]?js$/.test(file) && existsSync(path.join(REPO, file)))
  .sort();
const pluginFiles = tracked.filter((file) => file.startsWith(pluginRoot));
const pluginModules = pluginFiles.filter((file) => file.endsWith('.mjs'));
const appSources = runtimeSources.filter((file) => !file.startsWith(pluginRoot));
const daemonSource = /^(?:core|studio)\/daemon\//;
const browserSource = /^(?:user\/src|studio\/(?:core|modules)|remote\/pwa\/src)\//;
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

test('Law 2: plugins stay self-contained and every tracked generated bundle is fresh and LF-normalized', async () => {
  assertImportRules((await imports()).filter(({ file }) => file.startsWith(pluginRoot)), ({ file, specifier, target }) => {
    const plugin = file.split('/')[2];
    return specifier.startsWith('node:') || target?.startsWith(`${pluginRoot}${plugin}/`);
  });
  const built = await buildHookCore({ check: true });
  const generated = pluginFiles.filter((file) => file.endsWith('.gen.mjs'));
  assert.deepEqual(built.sort(), generated.sort());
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
  const definitionRoots = /^(?:core|studio|user\/src|remote\/(?:gateway|pwa\/src|shared))\//;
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

test('Law 5: Pure-DOM, legacy HTML access and runtime hook budgets', () => {
  const pureDom = runtimeSources.filter((file) => /^(?:studio\/modules\/|studio\/shared\/dom-kit\.mjs$|remote\/pwa\/src\/)/.test(file));
  const htmlAccesses = (file) => {
    const code = normalizedCode(file);
    // Preserve a quoted property used in bracket notation while ignoring HTML text strings.
    const masked = withoutStringContents(code, (_, index) => /\[ *$/.test(code.slice(Math.max(0, index - 8), index)));
    return [...masked.matchAll(htmlApi)].map((match) => masked.slice(match.index + match[0].length).trimStart());
  };
  for (const file of pureDom) assert.equal(htmlAccesses(file).length, 0, file);
  // Legacy modules may read HTML. Ratchet only mutations and API calls.
  const sinkSuffix = /^(?:\?\.\s*\(|\(|(?:\+|&&|\|\||\?\?)?=(?!=|>))/;
  const legacySinks = runtimeSources.filter((file) => file.startsWith('user/src/'))
    .reduce((total, file) => total + htmlAccesses(file).filter((suffix) => sinkSuffix.test(suffix)).length, 0);
  assert.ok(legacySinks <= baseline.userInnerHtmlMax, `User HTML sinks ${legacySinks} > ${baseline.userInnerHtmlMax}`);
  assert.ok(baseline.runtimeHooksMax <= 79, 'Runtime hook baseline may not exceed 79');
  assert.ok(RUNTIME_HOOK_KEYS.length <= baseline.runtimeHooksMax,
    `Runtime hook keys ${RUNTIME_HOOK_KEYS.length} > ${baseline.runtimeHooksMax}`);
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

test('Law 7: use z-index tokens and keep desktop !important declarations within budget', () => {
  const desktopStyles = [...gitLsFiles(['studio/styles/*.css']), 'user/custom.css'];
  const cssCode = (file) => readSrc(file).replace(/\/\*[\s\S]*?\*\//g, '');
  const validZValue =
    /^(?:auto|inherit|initial|unset|revert|-\d+|[+]?[0-5]|var\(\s*--agy-z-[a-z0-9-]+(?:\s*,\s*(?:[+-]?\d+|var\(\s*--agy-z-[a-z0-9-]+\s*\)))?\s*\))$/i;
  for (const file of [...desktopStyles, 'core/base.css']) {
    if (file === 'studio/styles/00-tokens.css') continue;
    const declarations = cssCode(file).matchAll(/(?:^|[;{])\s*z-index\s*:\s*([^;}!]+?)(?:\s*!\s*important)?\s*(?=[;}]|$)/gi);
    for (const [, rawValue] of declarations) {
      const value = rawValue.trim();
      assert.match(value, validZValue, `${file}: disallowed z-index '${value}' (use 0-5 or var(--agy-z-*))`);
    }
  }
  const count = desktopStyles.reduce((total, file) => total + [...cssCode(file).matchAll(/!\s*important\b/gi)].length, 0);
  assert.ok(count <= baseline.cssImportantMax, `Desktop !important declarations ${count} > ${baseline.cssImportantMax}`);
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

test('Tracked authored ESM stays below 1500 lines', () => {
  // Existing large tests and vendored snapshots are capped individually in the size baseline.
  const exceptions = new Map(Object.entries(baseline.authoredMjsLineExceptions));
  for (const file of tracked.filter((entry) => entry.endsWith('.mjs') && !entry.endsWith('.gen.mjs') && existsSync(path.join(REPO, entry)))) {
    const lines = countLines(file);
    if (exceptions.has(file)) {
      assert.ok(lines >= 1500, `Remove the line exception for ${file}`);
      assert.ok(lines <= exceptions.get(file), `${file}: ${lines} lines > ${exceptions.get(file)}`);
      exceptions.delete(file);
    } else {
      assert.ok(lines < 1500, `${file}: ${lines} lines must stay below 1500`);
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

  const hasLegacyRpcAliases = Object.values(RPC_CONTRACT).some(
    (spec) => Array.isArray(spec?.legacy) && spec.legacy.length > 0
  );
  if (hasLegacyRpcAliases) {
    parseTuple(RPC_LEGACY_ALIAS_REMOVE_IN, strictRe, 'RPC_LEGACY_ALIAS_REMOVE_IN');
    const rpcShim = COMPAT_SHIMS.find((s) => s.id === 'rpc-legacy-boundary-aliases');
    assert.ok(rpcShim, 'RPC_CONTRACT contains legacy aliases without a tracked rpc-legacy-boundary-aliases COMPAT_SHIMS entry');
    assert.equal(rpcShim.removeIn, RPC_LEGACY_ALIAS_REMOVE_IN, 'rpc-legacy-boundary-aliases removeIn must match RPC_LEGACY_ALIAS_REMOVE_IN');
  }

  assert.ok(Array.isArray(STATE_REGISTRY), 'STATE_REGISTRY must be an array');
  for (const entry of STATE_REGISTRY) {
    if (!entry || typeof entry !== 'object' || !('removeIn' in entry) || entry.removeIn === undefined) continue;
    const removeTuple = parseTuple(entry.removeIn, strictRe, `STATE_REGISTRY[${entry.name}].removeIn`);
    assert.ok(
      compareTuple(removeTuple, currentTuple) > 0,
      `Transitional STATE_REGISTRY entry '${entry.name}' expired (removeIn=${entry.removeIn} <= package.json=${pkgVersion}). Retire or remove it in studio/daemon/state-gc.mjs (${entry.owner}).`
    );
  }
});
