import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { waitFor } from './helpers/wait.mjs';
import { gitLsFiles } from './helpers/repo.mjs';
import { assertPrebuiltPluginAssets } from '../scripts/ci/smoke-prebuilt.mjs';
import { MANAGED_PLUGINS_DEFAULT, MANAGED_PLUGINS_OPTIONAL } from '../studio/install-manifest.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('install.sh / install.ps1 and uninstall --dry-run and pipe-mode isolation run cleanly against temp HOME', () => {
  const fakeHome = mkdtempSync(path.join(tmpdir(), 'maga-home-dry-'));
  try {
    const env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
    };
    if (process.platform === 'win32') {
      const installOut = execFileSync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'install.ps1'), '-DryRun'],
        { cwd: REPO, env, encoding: 'utf8', windowsHide: true }
      );
      assert.match(installOut, /\[dry-run\] os=Windows/);
      assert.match(installOut, /\[dry-run\] mode=(prebuilt|source|source-bootstrap)/);
      assert.match(installOut, /studio\/cli\.mjs install/);

      const installPreviewOut = execFileSync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'install.ps1'), '-DryRun', '-Preview'],
        { cwd: REPO, env, encoding: 'utf8', windowsHide: true }
      );
      assert.match(installPreviewOut, /studio\/cli\.mjs install --preview/);
      assert.match(installPreviewOut, /\[dry-run\] channel=stable/);

      const installEdgeOut = execFileSync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'install.ps1'), '-DryRun', '-Channel', 'edge'],
        { cwd: REPO, env, encoding: 'utf8', windowsHide: true }
      );
      assert.match(installEdgeOut, /\[dry-run\] channel=edge/);

      const uninstallOut = execFileSync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'uninstall.ps1'), '-DryRun'],
        { cwd: REPO, env, encoding: 'utf8', windowsHide: true }
      );
      assert.match(uninstallOut, /studio\/cli\.mjs rollback/);
      assert.match(uninstallOut, /install\.mjs uninstall/);
      assert.match(uninstallOut, /preserve:.*studio-prefs\.json/);
      assert.equal(existsSync(path.join(fakeHome, '.gemini')), false, 'dry-run must not mutate USERPROFILE/.gemini');
      return;
    }

    const installOut = execFileSync('bash', [path.join(REPO, 'install.sh'), '--dry-run'], {
      cwd: REPO,
      env,
      encoding: 'utf8',
    });
    assert.match(installOut, /\[dry-run\] os=Darwin/);
    assert.match(installOut, /\[dry-run\] channel=stable/);
    assert.match(installOut, /\[dry-run\] mode=(prebuilt|source|source-bootstrap)/);
    assert.match(installOut, /studio\/cli\.mjs install/);

    const installEdgeOut = execFileSync('bash', [path.join(REPO, 'install.sh'), '--dry-run', '--channel', 'edge'], {
      cwd: REPO,
      env,
      encoding: 'utf8',
    });
    assert.match(installEdgeOut, /\[dry-run\] channel=edge/);

    assert.throws(() => {
      execFileSync('bash', [path.join(REPO, 'install.sh'), '--dry-run', '--channel', 'bogus'], {
        cwd: REPO,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }, /non-zero|status 2|invalid --channel/i);

    const installNoRulesOut = execFileSync('bash', [path.join(REPO, 'install.sh'), '--dry-run', '--no-rules'], {
      cwd: REPO,
      env,
      encoding: 'utf8',
    });
    assert.match(installNoRulesOut, /studio\/cli\.mjs install --no-rules/);

    const installWithFlagsOut = execFileSync(
      'bash',
      [path.join(REPO, 'install.sh'), '--dry-run', '--with-rules', '--no-auto-relaunch'],
      { cwd: REPO, env, encoding: 'utf8' }
    );
    assert.match(installWithFlagsOut, /studio\/cli\.mjs install --with-rules --no-auto-relaunch/);

    const planOut = execFileSync('bash', [path.join(REPO, 'install.sh'), '--plan', '--with-rules', '--no-auto-relaunch'], {
      cwd: REPO,
      env,
      encoding: 'utf8',
    });
    assert.match(planOut, /AGY Studio Install Plan \(darwin/);
    assert.match(planOut, /maga-fast-io/);
    assert.match(planOut, /Will NEVER modify:/);
    assert.match(planOut, /~\/\.gemini\/config\/config\.json/);
    assert.match(planOut, /auto-relaunch=disabled/);

    const installPreviewOut = execFileSync('bash', [path.join(REPO, 'install.sh'), '--dry-run', '--preview'], {
      cwd: REPO,
      env,
      encoding: 'utf8',
    });
    assert.match(installPreviewOut, /studio\/cli\.mjs install --preview/);

    // Piped stdin mode must NOT trust $PWD/studio/cli.mjs; it must route to remote-clone ($INSTALL_DIR).
    const pipedScript = readFileSync(path.join(REPO, 'install.sh'), 'utf8');
    const pipedOut = execFileSync('bash', ['-s', '--', '--dry-run'], {
      cwd: REPO,
      env,
      input: pipedScript,
      encoding: 'utf8',
    });
    assert.match(pipedOut, /\[dry-run\] channel=stable/);
    assert.match(pipedOut, /\[dry-run\] mode=remote-clone/);
    assert.match(pipedOut, /checkout --detach/);
    assert.match(pipedOut, /npm ci --no-audit --no-fund/);

    const pipedEdgeOut = execFileSync('bash', ['-s', '--', '--dry-run', '--channel', 'edge'], {
      cwd: REPO,
      env,
      input: pipedScript,
      encoding: 'utf8',
    });
    assert.match(pipedEdgeOut, /\[dry-run\] channel=edge/);
    assert.match(pipedEdgeOut, /checkout -B main origin\/main/);

    const pipedPlanOut = execFileSync('bash', ['-s', '--', '--plan', '--no-auto-relaunch'], {
      cwd: REPO,
      env,
      input: pipedScript,
      encoding: 'utf8',
    });
    assert.match(pipedPlanOut, /AGY Studio Install Plan \(darwin, channel=stable, mode=remote-clone\)/);
    assert.match(pipedPlanOut, /auto-relaunch=disabled/);
    assert.match(pipedPlanOut, /~\/\.gemini\/config\/config\.json/);

    const uninstallOut = execFileSync('bash', [path.join(REPO, 'uninstall.sh'), '--dry-run'], {
      cwd: REPO,
      env,
      encoding: 'utf8',
    });
    assert.match(uninstallOut, /studio\/cli\.mjs rollback/);
    assert.match(uninstallOut, /install\.mjs uninstall/);
    assert.match(uninstallOut, /preserve:.*studio-prefs\.json/);

    assert.equal(existsSync(path.join(fakeHome, '.gemini')), false, 'dry-run must not mutate HOME/.gemini');
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

async function assertArchiveRuntimeTree(extractedRoot) {
  const files = gitLsFiles(['install.mjs', 'core', 'studio', 'user', 'remote', 'cli', 'vendor', 'assets']);
  const pluginFiles = files.filter((file) => file.startsWith('studio/plugin/'));
  const plugins = new Set(pluginFiles.map((file) => file.split('/')[2]));
  assert.deepEqual(plugins, new Set([...MANAGED_PLUGINS_DEFAULT, ...MANAGED_PLUGINS_OPTIONAL]));
  const { metafile } = await build({
    absWorkingDir: REPO,
    entryPoints: [
      'core/daemon.mjs', 'studio/cli.mjs', 'remote/gateway/server.mjs', 'install.mjs',
      ...pluginFiles.filter((file) => file.endsWith('.mjs')),
    ],
    outdir: 'archive-import-graph',
    platform: 'node',
    format: 'esm',
    bundle: true,
    packages: 'external',
    metafile: true,
    write: false,
  });
  // The import graph also finds dependencies outside the usual release roots. The
  // tracked tree covers entrypoints and assets loaded by path instead of import.
  const required = new Set([...files, ...Object.keys(metafile.inputs)]);
  const missing = [...required].filter((file) => !existsSync(path.join(extractedRoot, file)));
  assert.deepEqual(missing, [], 'Release archive is missing runtime files');
  assertPrebuiltPluginAssets(extractedRoot, REPO);
}

test('packRelease builds zero-npm-install macOS tarball with valid SHA-256, zero personal prefs, and clean manifest', async () => {
  const distOut = mkdtempSync(path.join(tmpdir(), 'maga-dist-'));
  const unpackDir = mkdtempSync(path.join(tmpdir(), 'maga-unpack-'));
  try {
    const { packRelease } = await import(pathToFileURL(path.join(REPO, 'studio', 'pack-release.mjs')).href);
    const { buildUserCustomJs } = await import(pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href);
    const { extractTarGzArchive, listTarGzEntries } = await import(
      pathToFileURL(path.join(REPO, 'studio', 'tar-gz.mjs')).href
    );
    const res = await packRelease({ outDir: distOut });
    assert.equal(res.ok, true);
    assert.equal(existsSync(res.archive), true);
    assert.equal(existsSync(res.sha256File), true);

    const expectedHash = crypto.createHash('sha256').update(readFileSync(res.archive)).digest('hex');
    assert.equal(res.sha256, expectedHash);
    const shaLine = readFileSync(res.sha256File, 'utf8').trim();
    assert.ok(shaLine.startsWith(`${expectedHash}  `));

    const tarEntries = listTarGzEntries(res.archive);
    const forbidden = tarEntries.filter((e) =>
      /(^|\/)(node_modules|\.git|\.agents|test|DEVELOPMENT_HISTORY\.md|studio-prefs\.json|project-suggestions-config\.json|gateway-identity\.json|pairing\.json|devices\.json|gateway\.pid|bridge\.sock)(\/|$)/.test(
        e
      ) || /^[^/]+\/AGENTS\.md$/.test(e)
    );
    assert.deepEqual(forbidden, [], `Forbidden paths leaked into release tarball: ${forbidden.join(', ')}`);

    extractTarGzArchive(res.archive, unpackDir);
    const extractedRoot = path.join(unpackDir, `agy-studio-v${res.version}-macos`);
    await assertArchiveRuntimeTree(extractedRoot);
    const pluginAssets = gitLsFiles(['studio/plugin']).filter((file) =>
      file.endsWith('/core.gen.mjs') || file.startsWith('studio/plugin/maga-opus-gate/hooks/roles/'));
    assert.equal(pluginAssets.filter((file) => file.endsWith('/core.gen.mjs')).length, 6);
    assert.equal(pluginAssets.filter((file) => file.includes('/roles/')).length, 7);
    for (const file of pluginAssets) {
      const asset = path.join(extractedRoot, file);
      const backup = `${asset}.test-backup`;
      renameSync(asset, backup);
      try {
        assert.throws(() => assertPrebuiltPluginAssets(extractedRoot), { message: `Prebuilt archive is missing ${file}` });
      } finally {
        renameSync(backup, asset);
      }
    }
    assert.equal(existsSync(path.join(extractedRoot, 'node_modules')), false, 'tarball must exclude node_modules');
    assert.equal(existsSync(path.join(extractedRoot, 'test')), false, 'tarball must exclude test/');
    assert.equal(existsSync(path.join(extractedRoot, 'user', 'custom.js')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'studio', 'prebuilt', 'studio-entry.js')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'remote', 'gateway', 'server.mjs')), true);
    for (const f of ['index.html', 'app.js', 'styles.css', 'manifest.webmanifest', 'sw.js']) {
      assert.equal(existsSync(path.join(extractedRoot, 'remote', 'pwa', 'dist', f)), true, `tarball missing remote/pwa/dist/${f}`);
    }
    assert.equal(existsSync(path.join(extractedRoot, 'install.sh')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'INSTALL.md')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'docs', 'INSTALL_AGENT.md')), true);

    // Verify packaged user/custom.js matches a clean build (no personal prefs baked in)
    const freshUser = await buildUserCustomJs({ writeToRepo: false, allowPrebuilt: false });
    const packedUser = readFileSync(path.join(extractedRoot, 'user', 'custom.js'), 'utf8');
    assert.equal(packedUser, freshUser.code, 'Packaged user/custom.js must match clean default build');

    // Run extracted studio/build.mjs in an environment WITHOUT node_modules using MAGA_USE_PREBUILT=1
    const fakeHome = path.join(unpackDir, 'fake-home');
    mkdirSync(fakeHome, { recursive: true });
    const verifyScript = `
      import { buildRemotePwa, buildStudioBundle, buildUserCustomJs } from './studio/build.mjs';
      const u = await buildUserCustomJs({ writeToRepo: false, allowPrebuilt: true });
      const b = await buildStudioBundle({ allowPrebuilt: true });
      const p = await buildRemotePwa({ allowPrebuilt: true });
      if (!u.prebuilt || u.bytes < 1000) throw new Error('Expected prebuilt user/custom.js');
      if (!p.prebuilt || !p.files?.['app.js']) throw new Error('Expected prebuilt remote PWA bundle');
      if (!b.jsBlock.includes('createMagaKernel') || !b.cssBlock.includes('studio-settings.css')) {
        throw new Error('Prebuilt studio bundle missing expected markers');
      }
      console.log(JSON.stringify({ ok: true, userBytes: u.bytes, studioBytes: b.jsBlock.length, remoteBytes: p.files['app.js'] }));
    `;
    const checkOut = execFileSync(process.execPath, ['--input-type=module', '-e', verifyScript], {
      cwd: extractedRoot,
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
        MAGA_USE_PREBUILT: '1',
      },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(checkOut.trim().split('\n').pop());
    assert.equal(parsed.ok, true);

    // Verify native installer --dry-run detects prebuilt mode inside unpacked archive
    const dryEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
    };
    const dryOut =
      process.platform === 'win32'
        ? execFileSync(
            'powershell',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(extractedRoot, 'install.ps1'), '-DryRun'],
            { cwd: extractedRoot, env: dryEnv, encoding: 'utf8', windowsHide: true }
          )
        : execFileSync('bash', [path.join(extractedRoot, 'install.sh'), '--dry-run'], {
            cwd: extractedRoot,
            env: dryEnv,
            encoding: 'utf8',
          });
    assert.match(dryOut, /\[dry-run\] mode=prebuilt/);
  } finally {
    rmSync(distOut, { recursive: true, force: true });
    rmSync(unpackDir, { recursive: true, force: true });
  }
});

test('packRelease builds zero-npm-install Windows zip with remote PWA, shared fs-paths, and Android exclusions', async () => {
  const distOut = mkdtempSync(path.join(tmpdir(), 'maga-win-dist-'));
  const unpackDir = mkdtempSync(path.join(tmpdir(), 'maga-win-unpack-'));
  try {
    const { packRelease } = await import(pathToFileURL(path.join(REPO, 'studio', 'pack-release.mjs')).href);
    const res = await packRelease({ outDir: distOut, platform: 'windows' });
    assert.equal(res.ok, true);
    assert.equal(path.basename(res.archive), `agy-studio-v${res.version}-windows.zip`);
    assert.equal(existsSync(res.archive), true);
    assert.equal(existsSync(res.sha256File), true);

    const expectedHash = crypto.createHash('sha256').update(readFileSync(res.archive)).digest('hex');
    assert.equal(res.sha256, expectedHash);

    if (process.platform === 'win32') {
      const srcExpr = res.archive.replace(/'/g, "''");
      const dstExpr = unpackDir.replace(/'/g, "''");
      const psScript = [
        "$ErrorActionPreference = 'Stop'",
        'Add-Type -AssemblyName System.IO.Compression.FileSystem',
        `[System.IO.Compression.ZipFile]::ExtractToDirectory('${srcExpr}', '${dstExpr}')`,
      ].join('; ');
      execFileSync('powershell', ['-NoProfile', '-Command', psScript], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      execFileSync('tar', ['-xf', res.archive, '-C', unpackDir]);
    }
    const extractedRoot = path.join(unpackDir, `agy-studio-v${res.version}-windows`);
    await assertArchiveRuntimeTree(extractedRoot);
    assert.equal(existsSync(path.join(extractedRoot, 'install.ps1')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'uninstall.ps1')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'user', 'custom.js')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'studio', 'prebuilt', 'studio-entry.js')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'remote', 'shared', 'fs-paths.mjs')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'remote', 'pwa', 'dist', 'app.js')), true);
    assert.equal(existsSync(path.join(extractedRoot, 'remote', 'android', '.gradle')), false);
    assert.equal(existsSync(path.join(extractedRoot, 'remote', 'android', 'app', 'build')), false);
    assert.equal(existsSync(path.join(extractedRoot, 'remote', 'android', 'local.properties')), false);
    assert.equal(existsSync(path.join(extractedRoot, 'node_modules')), false);
  } finally {
    rmSync(distOut, { recursive: true, force: true });
    rmSync(unpackDir, { recursive: true, force: true });
  }
});

test('studio CLI retires sync-rules and preserves fast-io migration and rollback', async () => {
  const { reconcileFastIoRules, isFastIoPluginInstalled } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'daemon', 'fast-io-service.mjs')).href
  );
  const fakeHome = mkdtempSync(path.join(tmpdir(), 'agy-rollback-home-'));
  try {
    const env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
    };
    const geminiDir = path.join(fakeHome, '.gemini');
    const pluginsDir = path.join(geminiDir, 'config', 'plugins');
    const agentsMd = path.join(geminiDir, 'AGENTS.md');
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(agentsMd, '# User Custom Rules\n- Keep my custom workflow.\n', 'utf8');

    // 1. Fresh default auto reconcile leaves AGENTS.md untouched and keeps maga-fast-io opt-in OFF
    const freshAuto = reconcileFastIoRules({ mode: 'auto', agentsMdPath: agentsMd, pluginsDir });
    assert.equal(freshAuto.ok, true);
    assert.equal(freshAuto.installed, false);
    assert.equal(freshAuto.skipped, true);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);
    assert.equal(readFileSync(agentsMd, 'utf8'), '# User Custom Rules\n- Keep my custom workflow.\n');

    assert.throws(
      () => execFileSync(process.execPath, [path.join(REPO, 'studio', 'cli.mjs'), 'sync-rules'], {
        cwd: REPO,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      (err) => err.status === 1 && /Unknown command: sync-rules/.test(err.stderr)
    );
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);
    assert.equal(readFileSync(agentsMd, 'utf8'), '# User Custom Rules\n- Keep my custom workflow.\n');

    // 3. Legacy ~/.gemini/AGENTS.md block is atomically stripped and migrated to maga-fast-io on auto reconcile
    writeFileSync(
      agentsMd,
      '# User Custom Rules\n- Keep my custom workflow.\n\n<!-- BEGIN agy-fast-io-pruned -->\nlegacy rule\n<!-- END agy-fast-io-pruned -->\n',
      'utf8'
    );
    const migrated = reconcileFastIoRules({ mode: 'auto', agentsMdPath: agentsMd, pluginsDir });
    assert.equal(migrated.ok, true);
    assert.equal(migrated.migratedFromLegacy, true);
    assert.equal(migrated.installed, true);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), true);
    const afterMigrate = readFileSync(agentsMd, 'utf8');
    assert.equal(afterMigrate.includes('agy-fast-io-pruned'), false, 'legacy block stripped atomically');
    assert.match(afterMigrate, /# User Custom Rules/);
    assert.match(afterMigrate, /Keep my custom workflow\./);

    // 3b. Missing END marker must never truncate user AGENTS.md content or rewrite disk
    writeFileSync(
      agentsMd,
      '# User Custom Rules\n<!-- BEGIN agy-fast-io-pruned -->\nunclosed legacy line\n# Trailing User Section\n',
      'utf8'
    );
    const unclosedRes = reconcileFastIoRules({ mode: 'disable', agentsMdPath: agentsMd, pluginsDir });
    assert.equal(unclosedRes.legacyRemoved, false, 'missing END marker must report legacyRemoved=false without rewriting');
    const afterUnclosed = readFileSync(agentsMd, 'utf8');
    assert.match(afterUnclosed, /# Trailing User Section/, 'missing END marker must never cut to EOF');

    // 4. Rollback removes maga-fast-io + other managed plugins and still strips any legacy AGENTS.md block
    writeFileSync(
      agentsMd,
      '# User Custom Rules\n- Keep my custom workflow.\n\n<!-- BEGIN agy-fast-io-pruned -->\nstale block\n<!-- END agy-fast-io-pruned -->\n',
      'utf8'
    );
    const rbOut = JSON.parse(
      execFileSync(process.execPath, [path.join(REPO, 'studio', 'cli.mjs'), 'rollback'], {
        cwd: REPO,
        env,
        encoding: 'utf8',
      })
    );
    assert.equal(rbOut.ok, true);
    assert.equal(rbOut.rules.removed, true);
    assert.equal(rbOut.fastIoPlugin.installed, false);
    assert.equal(rbOut.opusGatePlugin.installed, false);
    assert.equal(rbOut.autoCompactPlugin.installed, false);
    assert.equal(rbOut.gitWorkflowPlugin.installed, false);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);

    const afterRollback = readFileSync(agentsMd, 'utf8');
    assert.equal(afterRollback.includes('agy-fast-io-pruned'), false, 'rollback must strip fast-io rule block');
    assert.match(afterRollback, /# User Custom Rules/);
    assert.match(afterRollback, /Keep my custom workflow\./);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('static guard: production code never writes ~/.gemini/config/config.json or antigravity_state.pbtxt outside legacy rollback', () => {
  const roots = ['core', 'studio', 'user/src', 'remote', 'cli'];
  const files = [path.join(REPO, 'install.mjs')];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === 'prebuilt') continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (/\.(mjs|js)$/.test(ent.name)) files.push(abs);
    }
  };
  for (const r of roots) walk(path.join(REPO, r));

  const writeMultiLineRe = /\b(writeFileSync|writeFileAtomic|writeJsonAtomic|writeAtomicUtf8|appendFileSync|writeFile)\s*\([\s\S]{0,180}?(AGY_CONFIG_JSON|AGY_STATE_PBTXT|antigravity_state\.pbtxt|['"]\.gemini['"][\s\S]{0,40}['"]config\.json['"])/g;
  const hostRefRe = /\b(AGY_CONFIG_JSON|AGY_STATE_PBTXT)\b|antigravity_state\.pbtxt/;
  const allowedHostRefFiles = new Set([
    'install.mjs',
    'studio/cli.mjs',
    'studio/install-manifest.mjs',
  ]);
  const violations = [];
  for (const filePath of files) {
    const rel = path.relative(REPO, filePath).split(path.sep).join('/');
    let src = readFileSync(filePath, 'utf8');
    if (rel === 'install.mjs') {
      // Allow ONLY the explicitly marked legacy rollback helper (`revertStepUnlock`).
      const allowIdx = src.indexOf('LEGACY_HOST_FILE_RESTORE_ALLOWLIST');
      assert.ok(allowIdx !== -1, 'install.mjs must retain explicit LEGACY_HOST_FILE_RESTORE_ALLOWLIST marker');
      const revertStart = src.indexOf('async function revertStepUnlock(', allowIdx);
      const nextSection = src.indexOf('// AGENTS.md rule', revertStart);
      assert.ok(revertStart > allowIdx && nextSection > revertStart, 'revertStepUnlock bounds must be intact');
      src = src.slice(0, revertStart) + src.slice(nextSection);
    }
    if (hostRefRe.test(src) && !allowedHostRefFiles.has(rel)) {
      violations.push(`${rel}: unexpected host config/pbtxt reference outside read-only allowlist`);
    }
    for (const m of src.matchAll(writeMultiLineRe)) {
      violations.push(`${rel}: ${m[0].replace(/\s+/g, ' ')}`);
    }
  }
  assert.deepEqual(violations, [], `Forbidden host config disk write detected:\n${violations.join('\n')}`);

  const cliSrc = readFileSync(path.join(REPO, 'studio', 'cli.mjs'), 'utf8');
  assert.equal(/\bwriteFileSync\b/.test(cliSrc), false, 'studio/cli.mjs must not use non-atomic writeFileSync');
  assert.equal(cliSrc.includes('applyDefaultOrchestratorModelPreference'), false, 'orchestratorModel override must be removed');
  assert.equal(cliSrc.includes('applyCollapsedStepsPreference'), false, 'config.json collapsed-steps write must be removed');
  assert.equal(cliSrc.includes('project4kMode'), false, 'studio/cli.mjs must not silently write undeclared project4kMode');
});

test('install-manifest.mjs stays in sync with INSTALL.md, READMEs, and studio/cli.mjs plan', async () => {
  const { INSTALL_MANIFEST, buildInstallPlan } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'install-manifest.mjs')).href
  );
  const planJson = JSON.parse(
    execFileSync(
      process.execPath,
      [path.join(REPO, 'studio', 'cli.mjs'), 'plan', '--platform', 'win32', '--with-rules', '--no-auto-relaunch', '--json'],
      { cwd: REPO, encoding: 'utf8' }
    )
  );
  assert.equal(planJson.platform, 'win32');
  assert.equal(planJson.options.withRules, true);
  assert.equal(planJson.options.autoRelaunch, false);
  assert.deepEqual(planJson.plugins.default, [...INSTALL_MANIFEST.managedPluginsDefault]);
  assert.deepEqual(planJson.plugins.optionalEnabled, ['maga-fast-io']);
  assert.equal(buildInstallPlan({ platform: 'darwin' }).options.withRules, false);

  const installDoc = readFileSync(path.join(REPO, 'INSTALL.md'), 'utf8');
  const installAgentStub = readFileSync(path.join(REPO, 'docs', 'INSTALL_AGENT.md'), 'utf8');
  const readmeEn = readFileSync(path.join(REPO, 'README.md'), 'utf8');
  const readmeZh = readFileSync(path.join(REPO, 'README.zh-CN.md'), 'utf8');

  for (const pluginName of [...INSTALL_MANIFEST.managedPluginsDefault, ...INSTALL_MANIFEST.managedPluginsOptional]) {
    assert.ok(installDoc.includes(pluginName), `INSTALL.md missing manifest plugin ${pluginName}`);
  }
  assert.match(installDoc, /~\/\.gemini\/config\/config\.json/);
  assert.match(installDoc, /antigravity_state\.pbtxt/);
  assert.match(installDoc, /~\/\.gemini\/AGENTS\.md/);
  assert.match(installDoc, /--plan/);
  assert.match(installDoc, /-Plan/);
  assert.match(installDoc, /--with-rules/);
  assert.match(installDoc, /-WithRules/);
  assert.match(installDoc, /--no-auto-relaunch/);
  assert.match(installDoc, /-NoAutoRelaunch/);
  assert.match(installDoc, /com\.antigravity\.anti-claude\.daemon\.plist/);
  assert.match(installDoc, /AGYStudioDaemon/);
  assert.match(installDoc, /Method 1/);
  assert.match(installDoc, /Method 2/);
  assert.match(installDoc, /Method 3/);
  assert.match(installDoc, /Never Self-Terminate Antigravity/i);
  assert.equal(/STOP and do NOT attempt to execute/i.test(installDoc), false);

  assert.match(installAgentStub, /INSTALL\.md/);
  for (const doc of [readmeEn, readmeZh]) {
    assert.match(doc, /https:\/\/raw\.githubusercontent\.com\/LiWithDream\/agy-studio\/main\/INSTALL\.md/);
    assert.match(doc, /\[INSTALL\.md\]\(\.\/INSTALL\.md\)/);
    assert.match(doc, /install\.sh/);
    assert.match(doc, /install\.ps1/);
  }
  assert.match(readmeEn, /Paste This into Antigravity or Claude Code/);
  assert.match(readmeZh, /把下面这句话发给 Antigravity 或 Claude Code/);
});

test('studio-prefs applies one-time pendingHostSeed via host setPrefValue and clears it; resetAll preserves orchestratorModel', async (t) => {
  const { createStudioPrefsRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'studio-prefs.mjs')).href
  );
  const hostState = { verboseConversationSteps: true, orchestratorModel: 9999 };
  const calls = [];
  const fakePrefStore = {
    getState: () => ({
      getPrefValue: (k) => hostState[k],
      setPrefValue: async (k, v) => {
        hostState[k] = v;
        calls.push([k, v]);
      },
    }),
  };
  const fakeEl = {
    __reactFiber$seed: {
      return: null,
      dependencies: { firstContext: { memoizedValue: fakePrefStore, next: null } },
    },
  };
  const rpcCalls = [];
  const isClearSeedRpc = (action) => action === 'studio.hostSeed.clear' || action === 'clearPendingHostSeed';
  let clearSeedCount = 0;
  const clearSeedWaiters = [];
  const waitForClearSeedCount = (target) =>
    clearSeedCount >= target
      ? Promise.resolve()
      : new Promise((resolve) => clearSeedWaiters.push({ target, resolve }));
  const lsStore = new Map();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => {
      lsStore.set(k, String(v));
    },
    removeItem: (k) => lsStore.delete(k),
  };
  globalThis.document = {
    getElementById: (id) => (id === 'root' ? fakeEl : null),
    querySelectorAll: (sel) => (sel === '#root *' ? [fakeEl] : []),
    documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => '', hasAttribute: () => false },
  };
  globalThis.window = {
    __ag_test_pref_store: fakePrefStore,
    addEventListener() {},
    removeEventListener() {},
    __agProjectCall: async (action) => {
      rpcCalls.push(action);
      if (isClearSeedRpc(action)) {
        clearSeedCount += 1;
        for (let i = clearSeedWaiters.length - 1; i >= 0; i -= 1) {
          if (clearSeedCount >= clearSeedWaiters[i].target) {
            clearSeedWaiters.splice(i, 1)[0].resolve();
          }
        }
      }
      return { ok: true };
    },
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let rt = null;
  let rtReload = null;
  try {
    rt = createStudioPrefsRuntime({
      pendingHostSeed: { verboseConversationSteps: false, createdAt: 1700000001 },
    });
    const firstCleared = waitForClearSeedCount(1);
    t.mock.timers.tick(500);
    await firstCleared;
    assert.equal(hostState.verboseConversationSteps, false, 'pendingHostSeed applied via host prefStore');
    assert.equal(lsStore.get('agy_host_seed_applied_v1'), '1700000001', 'localStorage marks seed token applied');
    assert.ok(rpcCalls.some(isClearSeedRpc), 'daemon studio.hostSeed.clear RPC invoked once applied');

    // Simulate user turning verbose back ON and reloading while pendingHostSeed was not yet cleared on disk
    hostState.verboseConversationSteps = true;
    rtReload = createStudioPrefsRuntime({
      pendingHostSeed: { verboseConversationSteps: false, createdAt: 1700000001 },
    });
    const reloadCleared = waitForClearSeedCount(2);
    t.mock.timers.tick(550);
    await reloadCleared;
    assert.equal(
      hostState.verboseConversationSteps,
      true,
      'reload must NOT re-apply same pendingHostSeed token once localStorage flag is set'
    );

    await rt.resetAll();
    assert.equal(hostState.orchestratorModel, 9999, 'resetAll must not overwrite user orchestratorModel');
  } finally {
    rt?.dispose?.();
    rtReload?.dispose?.();
    t.mock.timers.reset();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
  }
});

test('public hygiene: no personal domains in tracked Android sources or test fixtures', () => {
  const checkedPaths = [
    path.join(REPO, 'remote', 'android', 'app', 'build.gradle.kts'),
    path.join(REPO, 'remote', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    path.join(REPO, 'test', 'remote-phase2.test.mjs'),
    path.join(REPO, 'test', 'fixtures', 'darwin', 'chrome-layout.json'),
    path.join(REPO, 'test', 'fixtures', 'win32', 'chrome-layout.json'),
  ];
  const personalDomain = ['agy.', 'miracle', 'li.com'].join('');
  const personalTenant = ['dark-unit', 'b0d1'].join('-');
  const personalRe = new RegExp(`${personalDomain.replace(/\./g, '\\.')}|${personalTenant}`, 'i');
  for (const filePath of checkedPaths) {
    const content = readFileSync(filePath, 'utf8');
    assert.equal(personalRe.test(content), false, `Personal domain found in ${path.relative(REPO, filePath)}`);
  }
});

test('android WebView keeps Cloudflare and IdP OAuth flows inside WebView and guards /cdn-cgi/access/ deep links', () => {
  const mainActivity = readFileSync(
    path.join(REPO, 'remote', 'android', 'app', 'src', 'main', 'java', 'com', 'agystudio', 'remote', 'MainActivity.kt'),
    'utf8'
  );
  assert.match(mainActivity, /target == "cloudflare\.com"\s*\|\|\s*target\.endsWith\("\.cloudflare\.com"\)/);
  assert.match(mainActivity, /onNonServerAuthPage/);
  assert.match(mainActivity, /fun isAccessCallbackPath\(/);
  assert.match(mainActivity, /path\.startsWith\("\/cdn-cgi\/access\/"\)/);
  assert.match(mainActivity, /isTrustedServerOrigin\(origin\)\s*&&\s*!isAccessCallbackPath\(url\)/);
  assert.match(mainActivity, /if\s*\(isAccessCallbackPath\(rawUrl\)\)/);
});

test('pack-release extractChangelogNotes and scripts/ci/release.mjs publishGitHubRelease stay aligned for v* tags', async () => {
  const { extractChangelogNotes } = await import(pathToFileURL(path.join(REPO, 'studio', 'pack-release.mjs')).href);
  const { publishGitHubRelease } = await import(pathToFileURL(path.join(REPO, 'scripts', 'ci', 'release.mjs')).href);

  const sample = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '- draft',
    '',
    '## [1.5.10] - 2026-12-01',
    '### Fixed',
    '- future patch',
    '',
    '## [1.5.1] - 2026-11-27',
    '### Fixed',
    '- exact target fix',
    '',
    '## [1.5.0] - 2026-11-27',
    '- older release',
  ].join('\n');

  assert.equal(extractChangelogNotes(sample, 'v1.5.1'), '### Fixed\n- exact target fix');
  assert.equal(extractChangelogNotes(sample, '1.5.10'), '### Fixed\n- future patch');
  assert.equal(extractChangelogNotes(sample, '9.9.9'), '');

  const realChangelog = readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
  const v151Notes = extractChangelogNotes(realChangelog, 'v1.5.1');
  assert.match(v151Notes, /chrome-geometry\.mjs/);
  assert.doesNotMatch(v151Notes, /## \[1\.5\.0\]/);

  const ciTmp = mkdtempSync(path.join(tmpdir(), 'agy-ci-release-'));
  try {
    const distDir = path.join(ciTmp, 'dist');
    const changelogPath = path.join(ciTmp, 'CHANGELOG.md');
    mkdirSync(distDir, { recursive: true });

    const runCase = (tag, withNotes, { exists = false } = {}) => {
      const ver = tag.replace(/^v/, '');
      for (const asset of [
        `agy-studio-v${ver}-macos.tar.gz`,
        `agy-studio-v${ver}-macos.tar.gz.sha256`,
        `agy-studio-v${ver}-windows.zip`,
        `agy-studio-v${ver}-windows.zip.sha256`,
      ]) {
        writeFileSync(path.join(distDir, asset), 'stub\n');
      }
      writeFileSync(
        changelogPath,
        withNotes ? `# Changelog\n\n## [${ver}] - 2026-12-01\n### Notes\n- test\n` : '# Changelog\n',
        'utf8'
      );

      const calls = [];
      let capturedNotesText = '';
      publishGitHubRelease({
        tag,
        distDir,
        changelogPath,
        runGh: (args) => {
          calls.push(args);
          if (args[0] === 'release' && args[1] === 'view') {
            return { status: exists ? 0 : 1, stdout: '', stderr: '' };
          }
          const nfIdx = args.indexOf('--notes-file');
          if (nfIdx !== -1 && args[nfIdx + 1]) {
            capturedNotesText = readFileSync(args[nfIdx + 1], 'utf8');
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      });
      return { calls, capturedNotesText };
    };

    const rcWithNotes = runCase('v2.0.0-rc.1', true);
    assert.deepEqual(rcWithNotes.calls.map((c) => c.slice(0, 3)), [
      ['release', 'view', 'v2.0.0-rc.1'],
      ['release', 'create', 'v2.0.0-rc.1'],
    ]);
    assert.ok(rcWithNotes.calls[1].includes('--notes-file'));
    assert.ok(rcWithNotes.calls[1].includes('--prerelease'));
    assert.ok(rcWithNotes.calls[1].includes('--latest=false'));
    assert.match(rcWithNotes.capturedNotesText, /### Notes/);

    const rcExisting = runCase('v2.0.0-rc.1', true, { exists: true });
    assert.deepEqual(rcExisting.calls.map((c) => c.slice(0, 3)), [
      ['release', 'view', 'v2.0.0-rc.1'],
      ['release', 'edit', 'v2.0.0-rc.1'],
      ['release', 'upload', 'v2.0.0-rc.1'],
    ]);
    assert.ok(rcExisting.calls[1].includes('--prerelease'));
    assert.ok(rcExisting.calls[2].includes('--clobber'));

    const betaGenNotes = runCase('v2.0.0-beta.1', false);
    assert.ok(betaGenNotes.calls[1].includes('--generate-notes'));
    assert.ok(betaGenNotes.calls[1].includes('--prerelease'));
    assert.ok(betaGenNotes.calls[1].includes('--latest=false'));

    const stableWithNotes = runCase('v2.0.0', true);
    assert.ok(stableWithNotes.calls[1].includes('--notes-file'));
    assert.equal(stableWithNotes.calls[1].includes('--prerelease'), false);
    assert.equal(stableWithNotes.calls[1].includes('--latest=false'), false);

    const stableExisting = runCase('v2.0.0', true, { exists: true });
    assert.deepEqual(stableExisting.calls.map((c) => c.slice(0, 2)), [
      ['release', 'view'],
      ['release', 'upload'],
    ]);
  } finally {
    rmSync(ciTmp, { recursive: true, force: true });
  }
});

test('install.sh and install.ps1 git ls-remote stable fallback crosses major versions (1.6.0 -> 2.0.0) and excludes prereleases', () => {
  const installSh = readFileSync(path.join(REPO, 'install.sh'), 'utf8');
  const installPs1 = readFileSync(path.join(REPO, 'install.ps1'), 'utf8');
  assert.doesNotMatch(installSh, /expectedMajor|major > expectedMajor/);
  assert.doesNotMatch(installPs1, /expectedMajor|major > expectedMajor/);

  const psMatch = installPs1.match(/\$resolverJs = @'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(psMatch, 'expected $resolverJs block in install.ps1');
  const psResolverJs = psMatch[1].replace(/\r\n/g, '\n');

  const tmp = mkdtempSync(path.join(tmpdir(), 'agy-installer-major-'));
  try {
    const bareDir = path.join(tmp, 'origin.git');
    const seedDir = path.join(tmp, 'seed');
    const cloneDir = path.join(tmp, 'clone');
    execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'main', seedDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'test@example.local']);

    const commitAndTag = (version, tag) => {
      writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version }) + '\n');
      execFileSync('git', ['-C', seedDir, 'add', 'package.json']);
      execFileSync('git', ['-C', seedDir, 'commit', '-m', `rel ${tag}`], { stdio: 'ignore' });
      execFileSync('git', ['-C', seedDir, 'tag', '-a', tag, '-m', tag]);
    };

    commitAndTag('1.6.0', 'v1.6.0');
    commitAndTag('1.7.0', 'v1.7.0');
    commitAndTag('2.0.0-rc.1', 'v2.0.0-rc.1');
    commitAndTag('2.0.0', 'v2.0.0');
    commitAndTag('2.1.0-beta.1', 'v2.1.0-beta.1');
    execFileSync('git', ['-C', bareDir, 'fetch', '--tags', seedDir, 'main:main'], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', cloneDir, 'checkout', '--detach', 'refs/tags/v1.6.0'], { stdio: 'ignore' });

    const psResolved = execFileSync(process.execPath, ['--input-type=module', '-', cloneDir, bareDir], {
      input: psResolverJs,
      env: { ...process.env, AGY_STUDIO_RELEASE_TAG: '' },
      encoding: 'utf8',
    }).trim();
    assert.equal(psResolved, 'v2.0.0');

    if (process.platform !== 'win32') {
      const shFuncMatch = installSh.match(/resolve_stable_tag\(\) \{[\s\S]*?\nEOF\r?\n\}/);
      assert.ok(shFuncMatch, 'expected resolve_stable_tag function in install.sh');
      const shResolved = execFileSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          `NODE_BIN="${process.execPath}"\n${shFuncMatch[0]}\nresolve_stable_tag "$1" "$2"`,
          '--',
          cloneDir,
          bareDir,
        ],
        {
          env: { ...process.env, AGY_STUDIO_RELEASE_TAG: '' },
          encoding: 'utf8',
        }
      ).trim();
      assert.equal(shResolved, 'v2.0.0');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/ci/release.mjs prunes prior superseded x.x.y patch releases on vX.Y.0 without deleting tags or minor releases', async () => {
  const {
    parseStableSemver,
    selectSupersededPatchReleases,
    pruneSupersededPatchReleases,
  } = await import(pathToFileURL(path.join(REPO, 'scripts', 'ci', 'release.mjs')).href);

  assert.deepEqual(parseStableSemver('v2.4.0'), { major: 2, minor: 4, patch: 0 });
  assert.deepEqual(parseStableSemver('v2.4.1'), { major: 2, minor: 4, patch: 1 });
  assert.equal(parseStableSemver('v2.5.0-rc.1'), null);

  const fixtureReleases = [
    { tagName: 'v2.4.1', isDraft: false, isPrerelease: false },
    { tagName: 'v2.4.0', isDraft: false, isPrerelease: false },
    { tagName: 'v2.3.2', isDraft: false, isPrerelease: false },
    { tagName: 'v2.3.0', isDraft: false, isPrerelease: false },
    { tagName: 'v2.1.0', isDraft: false, isPrerelease: false },
    { tagName: 'v2.0.2', isDraft: false, isPrerelease: false },
    { tagName: 'v2.0.1', isDraft: false, isPrerelease: false },
    { tagName: 'v2.0.0', isDraft: false, isPrerelease: false },
    { tagName: 'v1.7.0', isDraft: false, isPrerelease: false },
    { tagName: 'v1.5.1', isDraft: false, isPrerelease: false },
    { tagName: 'v2.2.1-draft', isDraft: true, isPrerelease: false },
    { tagName: 'v2.2.1', isDraft: true, isPrerelease: false },
    { tagName: 'v2.1.1', isDraft: false, isPrerelease: true },
  ];

  assert.deepEqual(selectSupersededPatchReleases('v2.4.0', fixtureReleases), ['v2.3.2', 'v2.0.2', 'v2.0.1', 'v1.5.1']);
  assert.deepEqual(selectSupersededPatchReleases('v2.4.1', fixtureReleases), []);
  assert.deepEqual(selectSupersededPatchReleases('v2.5.0-rc.1', fixtureReleases), []);
  assert.deepEqual(
    selectSupersededPatchReleases('v2.5.0', fixtureReleases),
    ['v2.4.1', 'v2.3.2', 'v2.0.2', 'v2.0.1', 'v1.5.1']
  );

  // Patch release skips pruning without touching gh
  let patchCalls = 0;
  const patchRes = pruneSupersededPatchReleases({
    tag: 'v2.4.1',
    runGh: () => {
      patchCalls += 1;
      return { status: 0, stdout: '[]', stderr: '' };
    },
  });
  assert.deepEqual(patchRes, { skipped: true, reason: 'not_minor_release', pruned: [], failed: [] });
  assert.equal(patchCalls, 0);

  // Dry-run returns candidates without invoking delete
  const dryCalls = [];
  const dryRes = pruneSupersededPatchReleases({
    tag: 'v2.4.0',
    repo: 'LiWithDream/agy-studio',
    dryRun: true,
    runGh: (args) => {
      dryCalls.push(args);
      return { status: 0, stdout: JSON.stringify(fixtureReleases), stderr: '' };
    },
  });
  assert.equal(dryCalls.length, 1);
  assert.deepEqual(dryCalls[0], [
    'release',
    'list',
    '-R',
    'LiWithDream/agy-studio',
    '--limit',
    '200',
    '--json',
    'tagName,isDraft,isPrerelease',
  ]);
  assert.deepEqual(dryRes, {
    skipped: false,
    dryRun: true,
    wouldPrune: ['v2.3.2', 'v2.0.2', 'v2.0.1', 'v1.5.1'],
    pruned: [],
    failed: [],
  });

  // Live prune deletes without --cleanup-tag and collects partial failures fail-soft
  const execCalls = [];
  const execRes = pruneSupersededPatchReleases({
    tag: 'v2.4.0',
    repo: 'LiWithDream/agy-studio',
    runGh: (args) => {
      execCalls.push(args);
      if (args[1] === 'list') {
        return { status: 0, stdout: JSON.stringify(fixtureReleases), stderr: '' };
      }
      assert.equal(args.includes('--cleanup-tag'), false, 'must keep git tags intact when pruning releases');
      if (args[2] === 'v2.0.2') {
        return { status: 1, stdout: '', stderr: 'simulated rate limit' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(execCalls.length, 5);
  assert.deepEqual(execRes.pruned, ['v2.3.2', 'v2.0.1', 'v1.5.1']);
  assert.equal(execRes.failed.length, 1);
  assert.equal(execRes.failed[0].tag, 'v2.0.2');
});
