import { test } from 'node:test';
import assert, { deepEqual, match, equal, throws, doesNotMatch } from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path, { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { HOOK_CORE_OUTPUTS } from '../../studio/hook-core/manifest.mjs';
import { gitLsFiles } from '../helpers/repo.mjs';
import { assertPrebuiltDaemonAssets, assertPrebuiltPluginAssets } from '../../scripts/ci/smoke-prebuilt.mjs';
import { MANAGED_PLUGINS_DEFAULT, MANAGED_PLUGINS_OPTIONAL, buildInstallPlan, formatInstallPlanText } from '../../studio/install-manifest.mjs';
import { reconcileCodexPlugin, isCodexPluginInstalled } from '../../core/daemon/services/codex-service.mjs';
import { JSDOM } from 'jsdom';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { makeTmpDir as makeTempDir } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
async function assertArchiveRuntimeTree(extractedRoot) {
  const files = gitLsFiles(['install.mjs', 'core', 'studio', 'user', 'remote', 'cli', 'vendor', 'assets']).filter((file) => !file.endsWith('.gen.mjs'));
  files.push(...HOOK_CORE_OUTPUTS);
  const pluginFiles = files.filter((file) => file.startsWith('studio/plugin/'));
  const plugins = new Set(pluginFiles.map((file) => file.split('/')[2])); deepEqual(plugins, new Set([...MANAGED_PLUGINS_DEFAULT, ...MANAGED_PLUGINS_OPTIONAL]));
  const { metafile } = await build({ absWorkingDir: REPO, entryPoints: ['core/daemon.mjs', 'studio/cli.mjs', 'remote/gateway/server.mjs', 'install.mjs',
    ...pluginFiles.filter((file) => file.endsWith('.mjs'))], outdir: 'archive-import-graph', platform: 'node', format: 'esm', bundle: true, packages: 'external',
    metafile: true, write: false });
  const required = new Set([...files, ...Object.keys(metafile.inputs)]);
  const missing = [...required].filter((file) => !existsSync(join(extractedRoot, file))); deepEqual(missing, []);
  const bundled = readdirSync(join(extractedRoot, 'studio', 'plugin'), { recursive: true }).filter((rel) => rel.endsWith('.gen.mjs')).map(
    (rel) => 'studio/plugin/' + rel.split(path.sep).join('/'));
  deepEqual(bundled.sort(), [...HOOK_CORE_OUTPUTS].sort()); assertPrebuiltDaemonAssets(extractedRoot, REPO); assertPrebuiltPluginAssets(extractedRoot, REPO);
}
const INSTALL = join(REPO, 'install.mjs');
const STATUSLINE = join(REPO, 'cli', 'statusline.mjs');
function parseTrailingJson(s) {
  const starts = s.startsWith('{') ? [0] : [];
  for (let i = s.indexOf('\n{'); i !== -1; i = s.indexOf('\n{', i + 1)) starts.push(i + 1);
  for (let j = starts.length - 1; j >= 0; j--) { try { return JSON.parse(s.slice(starts[j]).trim()); } catch {} }
  return null;
}

function makeCliHome({ withSettings = true, settingsContent = null, withDesktop = false } = {}) {
  const home = fixtureDir('anti-claude-cli-test-'), cliDir = join(home, '.gemini', 'antigravity-cli'); ensureDir(cliDir);
  if (withSettings) {
    const data = settingsContent ?? { model: 'Gemini 4 Neon', statusLine: { type: 'command', command: 'model tokens', enabled: false },
      toolPermission: 'always-proceed' };
    fs.writeFileSync(join(cliDir, 'settings.json'), JSON.stringify(data, null, 2));
  }
  fs.writeFileSync(join(home, '.gemini', 'AGENTS.md'), '# my rules\n');
  if (withDesktop) {
    const agy = join(home, '.gemini', 'antigravity'); ensureDir(agy);
    fs.writeFileSync(join(agy, 'antigravity_state.pbtxt'), 'product_skin: PRODUCT_SKIN_NON_TECHNICAL\n'); ensureDir(join(home, '.gemini', 'config'));
    writeJson(join(home, '.gemini', 'config', 'config.json'), { userSettings: { verboseConversationSteps: false } });
  }
  return { home, cliDir, read: (rel) => fs.readFileSync(join(home, rel), 'utf8'), exists: (rel) => fs.existsSync(join(home, rel)), cleanup: () => fs.rmSync(home, {
    recursive: true, force: true }) };
}

function makeHome({ withPreExistingUserFiles = false, withAllUserFiles = true } = {}) {
  const home = fixtureDir('anti-claude-test-'), agy = join(home, '.gemini', 'antigravity');
  const userDir = join(agy, 'anti-claude', 'user'); ensureDir(agy);
  if (withPreExistingUserFiles) {
    ensureDir(userDir);
    const u = (f, c) => fs.writeFileSync(join(userDir, f), c); u('custom.css', '/* my original css */\n');
    u('config.json', JSON.stringify({ enabled: true, modules: { i18n: true } }, null, 2));
    if (withAllUserFiles) { u('custom.js', '/* my original js */\n'); u('i18n.override.json', '{"Hello":"你好"}\n'); }
  }
  fs.writeFileSync(join(agy, 'antigravity_state.pbtxt'), 'foo: 1\nproduct_skin: PRODUCT_SKIN_NON_TECHNICAL\n'); ensureDir(join(home, '.gemini', 'config'));
  writeJson(join(home, '.gemini', 'config', 'config.json'), { userSettings: { verboseConversationSteps: false, other: 1 } });
  fs.writeFileSync(join(home, '.gemini', 'AGENTS.md'), '# my rules\n');
  return { home, user: (f) => join(userDir, f), read: (rel) => fs.readFileSync(join(home, rel), 'utf8'), readUser: (f) => fs.readFileSync(join(userDir, f),
    'utf8'), exists: (rel) => fs.existsSync(join(home, rel)), cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function runCliInstall(h, args, env = {}) {
  const r = spawnSync(process.execPath, [INSTALL, ...args], { encoding: 'utf8', env: { ...process.env, HOME: h.home, USERPROFILE: h.home, APPDATA: join(h.home,
    'AppData', 'Roaming'), LOCALAPPDATA: join(h.home, 'AppData', 'Local'), ANTI_CLAUDE_NO_NETWORK: '1', ANTI_CLAUDE_NO_LAUNCHD: '1', ANTI_CLAUDE_NO_CDP: '1',
    ANTI_CLAUDE_NO_FONTS: '1', ANTI_CLAUDE_NO_CLI: '1', ...env } });
  return { status: r.status, out: parseTrailingJson(r.stdout || ''), stdout: r.stdout, stderr: r.stderr };
}

function runDesktopInstall(h, args, env = {}) { return runCliInstall(h, args, { FAKE_VERIFY_OK: '1', ...env }); }
const STUDIO_CLI = join(REPO, 'studio', 'cli.mjs');
function makeSandboxHome() {
  const home = fixtureDir('agy-oobe-home-'), agy = join(home, '.gemini', 'antigravity'); ensureDir(agy); ensureDir(join(home, '.gemini', 'config'));
  fs.writeFileSync(join(home, '.gemini', 'AGENTS.md'), '# user rules\n');
  return { home, stateDir: join(agy, 'anti-claude'), userDir: join(agy, 'anti-claude', 'user'), baseDir: join(agy, 'anti-claude', 'base'), pluginsDir: join(home,
    '.gemini', 'config', 'plugins'), cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function makeIsolatedEnv(home, extra = {}) {
  return { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    ANTI_CLAUDE_STATE_DIR: join(home, '.gemini', 'antigravity', 'anti-claude'), ANTI_CLAUDE_PLUGINS_DIR: join(home, '.gemini', 'config', 'plugins'),
    ANTI_CLAUDE_NO_NETWORK: '1', ANTI_CLAUDE_NO_LAUNCHD: '1', ANTI_CLAUDE_NO_CDP: '1', ANTI_CLAUDE_NO_FONTS: '1', ANTI_CLAUDE_NO_CLI: '1', FAKE_VERIFY_OK: '1',
    ...extra };
}

function runNode(scriptPath, args, home, extraEnv = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], { cwd: REPO, encoding: 'utf8', env: makeIsolatedEnv(home, extraEnv), windowsHide: true });
  return { status: res.status, out: parseTrailingJson(res.stdout || ''), stdout: res.stdout || '', stderr: res.stderr || '' };
}

function createAntigravityDom() {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
      <aside class="bg-sidebar">
        <div id="native-projects-host">
          <div data-testid="project-header"><span>Projects</span></div>
          <div id="native-project-row" class="native-project-row">Alpha Case</div>
        </div>
        <button data-testid="automations-button">Automations</button>
        <span id="i18n-target">New Chat</span>
      </aside>
      <main>
        <div id="antigravity.agentSidePanelInputBox">
          <div class="agy-composer-footer">
            <div><span>Model</span></div>
            <div><button data-testid="send-button">Send</button></div>
          </div>
        </div>
      </main>
    </body></html>`, {
    runScripts: 'outside-only', url: 'http://127.0.0.1/c/11111111-2222-3333-4444-555555555555', pretendToBeVisual: true });
  const { window } = dom;
  const doc = window.document; window.__APP_CONFIG__ = { productName: 'antigravity' };
  const fakeStore = { getState: () => ({ sidebarProjects: { projects: [{ id: 'proj-1', name: 'Alpha Case', folderUris: ['file:///tmp/alpha-case'] }] },
    trajectorySummaries: { summaries: { 'chat-1': { id: 'chat-1', title: 'Alpha Chat', updatedAt: { seconds: 1700000000 } } }, indexes: { byProject: { 'proj-1': [
    'chat-1'] } } } }), subscribe: () => () => {}, dispatch: () => {} };
  const headerEl = doc.querySelector('[data-testid="project-header"]');
  headerEl.__reactFiber$oobe = { dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: null } }, return: null };
  return { dom, window, doc, disposeAndClose: () => {
    try {
      if (Array.isArray(window.__ag_cleanup_fns)) {
        for (const fn of window.__ag_cleanup_fns.splice(0)) { try { fn(); } catch {} }
      }
      window.__agyStudio?.dispose();
    } catch {}
    window.close();
  } };
}

test('install.sh / install.ps1 and uninstall --dry-run and pipe-mode isolation run cleanly against temp HOME', () => {
  const fakeHome = fixtureDir('maga-home-dry-');
  try {
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, APPDATA: join(fakeHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(fakeHome, 'AppData',
      'Local') };
    if (process.platform === 'win32') {
      const installOut = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'install.ps1'), '-DryRun'], { cwd: REPO, env,
        encoding: 'utf8', windowsHide: true });
      for (const pattern of [/\[dry-run\] os=Windows/, /\[dry-run\] mode=(prebuilt|source|source-bootstrap)/, /studio\/cli\.mjs install/]) match(installOut,
        pattern);
      const installPreviewOut = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'install.ps1'), '-DryRun', '-Preview'],
        { cwd: REPO, env, encoding: 'utf8', windowsHide: true });
      for (const pattern of [/studio\/cli\.mjs install --preview/, /\[dry-run\] channel=stable/]) match(installPreviewOut, pattern);
      const installEdgeOut = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'install.ps1'), '-DryRun', '-Channel',
        'edge'], { cwd: REPO, env, encoding: 'utf8', windowsHide: true });
      match(installEdgeOut, /\[dry-run\] channel=edge/);
      const uninstallOut = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'uninstall.ps1'), '-DryRun'], { cwd: REPO,
        env, encoding: 'utf8', windowsHide: true });
      for (const pattern of [/studio\/cli\.mjs rollback/, /install\.mjs uninstall/, /preserve:.*studio-prefs\.json/]) match(uninstallOut, pattern);
      equal(existsSync(join(fakeHome, '.gemini')), false);
      return;
    }
    const installOut = execFileSync('bash', [join(REPO, 'install.sh'), '--dry-run'], { cwd: REPO, env, encoding: 'utf8' });
    for (const pattern of [/\[dry-run\] os=Darwin/, /\[dry-run\] channel=stable/, /\[dry-run\] mode=(prebuilt|source|source-bootstrap)/,
      /studio\/cli\.mjs install/]) match(installOut, pattern);
    const installEdgeOut = execFileSync('bash', [join(REPO, 'install.sh'), '--dry-run', '--channel', 'edge'], { cwd: REPO, env, encoding: 'utf8' });
    match(installEdgeOut, /\[dry-run\] channel=edge/);
    throws(() => {
      execFileSync('bash', [join(REPO, 'install.sh'), '--dry-run', '--channel', 'bogus'], { cwd: REPO, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    }, /non-zero|status 2|invalid --channel/i);
    const installNoRulesOut = execFileSync('bash', [join(REPO, 'install.sh'), '--dry-run', '--no-rules'], { cwd: REPO, env, encoding: 'utf8' });
    match(installNoRulesOut, /studio\/cli\.mjs install --no-rules/);
    const installWithFlagsOut = execFileSync('bash', [join(REPO, 'install.sh'), '--dry-run', '--with-rules', '--no-auto-relaunch'], { cwd: REPO, env,
      encoding: 'utf8' });
    match(installWithFlagsOut, /studio\/cli\.mjs install --with-rules --no-auto-relaunch/);
    const planOut = execFileSync('bash', [join(REPO, 'install.sh'), '--plan', '--with-rules', '--no-auto-relaunch'], { cwd: REPO, env, encoding: 'utf8' });
    for (const pattern of [/AGY Studio Install Plan \(darwin/, /conduct rules \(maga-fast-io\)=enabled \(default\)/, /maga-fast-io/, /Will NEVER modify:/,
      /~\/\.gemini\/config\/config\.json/, /auto-relaunch=disabled/]) match(planOut, pattern);
    const planNoRulesOut = execFileSync('bash', [join(REPO, 'install.sh'), '--plan', '--no-rules'], { cwd: REPO, env, encoding: 'utf8' });
    for (const pattern of [/conduct rules \(maga-fast-io\)=disabled \(--no-rules\)/, /5 managed Antigravity/]) match(planNoRulesOut, pattern);
    const installPreviewOut = execFileSync('bash', [join(REPO, 'install.sh'), '--dry-run', '--preview'], { cwd: REPO, env, encoding: 'utf8' });
    match(installPreviewOut, /studio\/cli\.mjs install --preview/);
    const pipedScript = readFileSync(join(REPO, 'install.sh'), 'utf8');
    const pipedOut = execFileSync('bash', ['-s', '--', '--dry-run'], { cwd: REPO, env, input: pipedScript, encoding: 'utf8' });
    for (const pattern of [/\[dry-run\] channel=stable/, /\[dry-run\] mode=remote-clone/, /checkout --detach/, /npm ci --no-audit --no-fund/]) match(pipedOut,
      pattern);
    const pipedEdgeOut = execFileSync('bash', ['-s', '--', '--dry-run', '--channel', 'edge'], { cwd: REPO, env, input: pipedScript, encoding: 'utf8' });
    for (const pattern of [/\[dry-run\] channel=edge/, /checkout -B main origin\/main/]) match(pipedEdgeOut, pattern);
    const pipedPlanOut = execFileSync('bash', ['-s', '--', '--plan', '--no-auto-relaunch'], { cwd: REPO, env, input: pipedScript, encoding: 'utf8' });
    for (const pattern of [/AGY Studio Install Plan \(darwin, channel=stable, mode=remote-clone\)/, /auto-relaunch=disabled/,
      /~\/\.gemini\/config\/config\.json/]) match(pipedPlanOut, pattern);
    const uninstallOut = execFileSync('bash', [join(REPO, 'uninstall.sh'), '--dry-run'], { cwd: REPO, env, encoding: 'utf8' });
    for (const pattern of [/studio\/cli\.mjs rollback/, /install\.mjs uninstall/, /preserve:.*studio-prefs\.json/]) match(uninstallOut, pattern);
    equal(existsSync(join(fakeHome, '.gemini')), false);
  } finally { rmSync(fakeHome, { recursive: true, force: true }); }
});

test('packRelease builds zero-npm-install macOS tarball with valid SHA-256, zero personal prefs, and clean manifest', { skip: process.platform === 'win32' }, async () => {
  const distOut = fixtureDir('maga-dist-'), unpackDir = fixtureDir('maga-unpack-');
  try {
    const { packRelease } = await import('../../studio/pack-release.mjs');
    const { buildUserCustomJs } = await import('../../studio/build.mjs');
    const { extractTarGzArchive, listTarGzEntries } = await import('../../studio/tar-gz.mjs');
    const res = await packRelease({ outDir: distOut }); equal(res.ok, true); equal(existsSync(res.archive), true); equal(existsSync(res.sha256File), true);
    const expectedHash = crypto.createHash('sha256').update(readFileSync(res.archive)).digest('hex'); equal(res.sha256, expectedHash);
    const shaLine = readFileSync(res.sha256File, 'utf8').trim(); assert.ok(shaLine.startsWith(`${expectedHash}  `));
    const tarEntries = listTarGzEntries(res.archive);
    const forbidden = tarEntries.filter((e) => /(^|\/)(node_modules|\.git|\.agents|test|DEVELOPMENT_HISTORY\.md|studio-prefs\.json|project-suggestions-config\.json|gateway-identity\.json|pairing\.json|devices\.json|gateway\.pid|bridge\.sock)(\/|$)/.test(
      e) || /^[^/]+\/AGENTS\.md$/.test(e));
    deepEqual(forbidden, [], `Forbidden paths leaked into release tarball: ${forbidden.join(', ')}`); extractTarGzArchive(res.archive, unpackDir);
    const extractedRoot = join(unpackDir, `agy-studio-v${res.version}-macos`); await assertArchiveRuntimeTree(extractedRoot);
    const roles = gitLsFiles(['studio/plugin/maga-opus-gate/hooks/roles/*.mjs']); equal(roles.length, 5); equal(HOOK_CORE_OUTPUTS.length, 8);
    for (const file of [...HOOK_CORE_OUTPUTS, ...roles]) {
      const asset = join(extractedRoot, file), backup = `${asset}.test-backup`; renameSync(asset, backup);
      try { throws(() => assertPrebuiltPluginAssets(extractedRoot), { message: `Prebuilt archive is missing ${file}` }); } finally { renameSync(backup, asset); }
    }
    for (const [input, expected] of [[join(extractedRoot, 'node_modules'), false], [join(extractedRoot, 'test'), false], [join(extractedRoot, 'user', 'custom.js'),
      true], [join(extractedRoot, 'studio', 'prebuilt', 'studio-entry.js'), true], [join(extractedRoot, 'remote', 'gateway', 'server.mjs'), true]]) equal(
      existsSync(input), expected);
    for (const f of ['index.html', 'app.js', 'styles.css', 'manifest.webmanifest', 'sw.js']) { equal(existsSync(join(extractedRoot, 'remote', 'pwa', 'dist', f)),
      true, `tarball missing remote/pwa/dist/${f}`); }
    for (const [input, expected] of [[join(extractedRoot, 'install.sh'), true], [join(extractedRoot, 'INSTALL.md'), true], [join(extractedRoot, 'docs',
      'INSTALL_AGENT.md'), true]]) equal(existsSync(input), expected);
    const freshUser = await buildUserCustomJs({ writeToRepo: false, allowPrebuilt: false });
    const packedUser = readFileSync(join(extractedRoot, 'user', 'custom.js'), 'utf8'); equal(packedUser, freshUser.code);
    const fakeHome = join(unpackDir, 'fake-home'); mkdirSync(fakeHome, { recursive: true });
    const verifyScript = `
      import { buildRemotePwa, buildStudioBundle, buildUserCustomJs } from './studio/build.mjs';
      const u = await buildUserCustomJs({ writeToRepo: false, allowPrebuilt: true });
      const b = await buildStudioBundle({ allowPrebuilt: true });
      const p = await buildRemotePwa({ allowPrebuilt: true });
      if (!u.prebuilt || u.bytes < 1000) throw new Error('Expected prebuilt user/custom.js');
      if (!p.prebuilt || !p.files?.['app.js']) throw new Error('Expected prebuilt remote PWA bundle');
      if (b.jsBlock !== u.code || !u.code.includes('__agyStudio') || !b.cssBlock.includes('studio-settings.css')) {
        throw new Error('Prebuilt studio bundle missing expected markers');
      }
      console.log(JSON.stringify({ ok: true, userBytes: u.bytes, studioBytes: b.jsBlock.length, remoteBytes: p.files['app.js'] }));
    `;
    const checkOut = execFileSync(process.execPath, ['--input-type=module', '-e', verifyScript], { cwd: extractedRoot, env: { ...process.env, HOME: fakeHome,
      USERPROFILE: fakeHome, APPDATA: join(fakeHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'), MAGA_USE_PREBUILT: '1' },
      encoding: 'utf8' });
    const parsed = JSON.parse(checkOut.trim().split('\n').pop()); equal(parsed.ok, true);
    const dryEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, APPDATA: join(fakeHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(fakeHome, 'AppData',
      'Local') };
    const dryOut = process.platform === 'win32' ? execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(extractedRoot,
      'install.ps1'), '-DryRun'], { cwd: extractedRoot, env: dryEnv, encoding: 'utf8', windowsHide: true }) : execFileSync('bash', [join(extractedRoot,
      'install.sh'), '--dry-run'], { cwd: extractedRoot, env: dryEnv, encoding: 'utf8' });
    match(dryOut, /\[dry-run\] mode=prebuilt/);
  } finally { rmSync(distOut, { recursive: true, force: true }); rmSync(unpackDir, { recursive: true, force: true }); }
});

test('packRelease builds zero-npm-install Windows zip with remote PWA, shared fs-paths, and Android exclusions', { skip: process.platform !== 'win32' }, async () => {
  const distOut = fixtureDir('maga-win-dist-'), unpackDir = fixtureDir('maga-win-unpack-');
  try {
    const { packRelease } = await import('../../studio/pack-release.mjs');
    const res = await packRelease({ outDir: distOut, platform: 'windows' }); equal(res.ok, true);
    equal(path.basename(res.archive), `agy-studio-v${res.version}-windows.zip`); equal(existsSync(res.archive), true); equal(existsSync(res.sha256File), true);
    const expectedHash = crypto.createHash('sha256').update(readFileSync(res.archive)).digest('hex'); equal(res.sha256, expectedHash);
    if (process.platform === 'win32') {
      const srcExpr = res.archive.replace(/'/g, "''"), dstExpr = unpackDir.replace(/'/g, "''");
      const psScript = ["$ErrorActionPreference = 'Stop'", 'Add-Type -AssemblyName System.IO.Compression.FileSystem',
        `[System.IO.Compression.ZipFile]::ExtractToDirectory('${srcExpr}', '${dstExpr}')`].join('; ');
      execFileSync('powershell', ['-NoProfile', '-Command', psScript], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } else { execFileSync('tar', ['-xf', res.archive, '-C', unpackDir]); }
    const extractedRoot = join(unpackDir, `agy-studio-v${res.version}-windows`); await assertArchiveRuntimeTree(extractedRoot);
    for (const [input, expected] of [[join(extractedRoot, 'install.ps1'), true], [join(extractedRoot, 'uninstall.ps1'), true], [join(extractedRoot, 'user',
      'custom.js'), true], [join(extractedRoot, 'studio', 'prebuilt', 'studio-entry.js'), true], [join(extractedRoot, 'remote', 'shared', 'fs-paths.mjs'), true], [
      join(extractedRoot, 'remote', 'pwa', 'dist', 'app.js'), true]]) equal(existsSync(input), expected);
    for (const [input, expected] of [[join(extractedRoot, 'remote', 'android', '.gradle'), false], [join(extractedRoot, 'remote', 'android', 'app', 'build'),
      false], [join(extractedRoot, 'remote', 'android', 'local.properties'), false], [join(extractedRoot, 'node_modules'), false]]) equal(existsSync(input),
      expected);
  } finally { rmSync(distOut, { recursive: true, force: true }); rmSync(unpackDir, { recursive: true, force: true }); }
});

test('Fast I/O plugin follows studio-prefs.json and rollback preserves user rules', async () => {
  const { reconcileFastIoRules, isFastIoPluginInstalled } = await import('../../core/daemon/services/fast-io-service.mjs');
  const fakeHome = fixtureDir('agy-rollback-home-');
  try {
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, APPDATA: join(fakeHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(fakeHome, 'AppData',
      'Local') };
    const geminiDir = join(fakeHome, '.gemini'), pluginsDir = join(geminiDir, 'config', 'plugins');
    const stateDir = join(geminiDir, 'antigravity', 'anti-claude'), studioPrefsPath = join(stateDir, 'studio-prefs.json');
    const agentsMd = join(geminiDir, 'AGENTS.md'); mkdirSync(geminiDir, { recursive: true }); mkdirSync(stateDir, { recursive: true });
    const initialUserRules = '# User Custom Rules\n<!-- BEGIN agy-fast-io-pruned -->\nuser text\n<!-- END agy-fast-io-pruned -->\n';
    writeFileSync(agentsMd, initialUserRules);
    const freshAuto = reconcileFastIoRules({ mode: 'auto', pluginsDir, studioPrefsPath }); expectFields(freshAuto, { ok: true, installed: true });
    equal(isFastIoPluginInstalled({ pluginsDir }), true); equal(readFileSync(agentsMd, 'utf8'), initialUserRules);
    const installedPluginRule = readFileSync(join(pluginsDir, 'maga-fast-io', 'rules', 'AGENTS.md'), 'utf8');
    for (const pattern of [/<!-- BEGIN maga-fast-io-rule -->/, /<!-- END maga-fast-io-rule -->/]) match(installedPluginRule, pattern);
    writeFileSync(studioPrefsPath, JSON.stringify({ fastIoRulesEnabled: false }));
    const prefDisabled = reconcileFastIoRules({ mode: 'auto', pluginsDir, studioPrefsPath });
    expectFields(prefDisabled, { ok: true, installed: false, disabledByPref: true, removed: true }); equal(isFastIoPluginInstalled({ pluginsDir }), false);
    equal(readFileSync(agentsMd, 'utf8'), initialUserRules);
    throws(() => execFileSync(process.execPath, [join(REPO, 'studio', 'cli.mjs'), 'sync-rules'], { cwd: REPO, env, encoding: 'utf8', stdio: ['ignore', 'pipe',
      'pipe'] }), (err) => err.status === 1 && /Unknown command: sync-rules/.test(err.stderr));
    equal(isFastIoPluginInstalled({ pluginsDir }), false); equal(readFileSync(agentsMd, 'utf8'), initialUserRules);
    writeFileSync(studioPrefsPath, JSON.stringify({ schemaVersion: 3, fastIoRulesEnabled: true }));
    equal(reconcileFastIoRules({ pluginsDir, studioPrefsPath }).installed, true); equal(readFileSync(agentsMd, 'utf8'), initialUserRules);
    const rbOut = JSON.parse(execFileSync(process.execPath, [join(REPO, 'studio', 'cli.mjs'), 'rollback'], { cwd: REPO, env, encoding: 'utf8' }));
    equal(rbOut.ok, true); equal(rbOut.rules.removed, true); equal(rbOut.fastIoPlugin.installed, false); equal(rbOut.opusGatePlugin.installed, false);
    equal(rbOut.autoCompactPlugin.installed, false); equal(rbOut.gitWorkflowPlugin.installed, false); equal(isFastIoPluginInstalled({ pluginsDir }), false);
    equal(readFileSync(agentsMd, 'utf8'), initialUserRules);
  } finally { rmSync(fakeHome, { recursive: true, force: true }); }
});

test('install-manifest.mjs stays in sync with INSTALL.md, READMEs, and studio/cli.mjs plan', async () => {
  const { INSTALL_MANIFEST, buildInstallPlan } = await import('../../studio/install-manifest.mjs');
  const planJson = JSON.parse(execFileSync(process.execPath, [join(REPO, 'studio', 'cli.mjs'), 'plan', '--platform', 'win32', '--with-rules', '--no-auto-relaunch',
    '--json'], { cwd: REPO, encoding: 'utf8' }));
  equal(planJson.platform, 'win32'); expectFields(planJson.options, { withRules: true, noRules: false, autoRelaunch: false });
  deepEqual(planJson.plugins.default, [...INSTALL_MANIFEST.managedPluginsDefault]); equal(planJson.plugins.default.length, 6);
  equal(planJson.plugins.default.includes('maga-fast-io'), true); expectFields(planJson.plugins, { optionalAvailable: [...MANAGED_PLUGINS_OPTIONAL], optionalEnabled: [] });
  const defaultDarwinPlan = buildInstallPlan({ platform: 'darwin' }); expectFields(defaultDarwinPlan.options, { withRules: true, noRules: false });
  equal(defaultDarwinPlan.plugins.default.includes('maga-fast-io'), true);
  const noRulesDarwinPlan = buildInstallPlan({ platform: 'darwin', noRules: true }); expectFields(noRulesDarwinPlan.options, { withRules: false, noRules: true });
  equal(noRulesDarwinPlan.plugins.default.includes('maga-fast-io'), false); equal(noRulesDarwinPlan.plugins.default.length, 5);
  const installDoc = readFileSync(join(REPO, 'INSTALL.md'), 'utf8');
  const installAgentStub = readFileSync(join(REPO, 'docs', 'INSTALL_AGENT.md'), 'utf8');
  const readmeEn = readFileSync(join(REPO, 'README.md'), 'utf8');
  const readmeZh = readFileSync(join(REPO, 'README.zh-CN.md'), 'utf8');
  for (const pluginName of [...INSTALL_MANIFEST.managedPluginsDefault, ...INSTALL_MANIFEST.managedPluginsOptional]) { assert.ok(installDoc.includes(pluginName),
    `INSTALL.md missing manifest plugin ${pluginName}`); }
  for (const pattern of [/~\/\.gemini\/config\/config\.json/, /antigravity_state\.pbtxt/, /~\/\.gemini\/AGENTS\.md/, /--plan/, /-Plan/, /--with-rules/]) match(
    installDoc, pattern);
  for (const pattern of [/-WithRules/, /--no-auto-relaunch/, /-NoAutoRelaunch/, /com\.antigravity\.anti-claude\.daemon\.plist/, /AGYStudioDaemon/,
    /Method 1/]) match(installDoc, pattern);
  for (const pattern of [/Method 2/, /Method 3/, /Never Self-Terminate Antigravity/i]) match(installDoc, pattern);
  equal(/STOP and do NOT attempt to execute/i.test(installDoc), false); match(installAgentStub, /INSTALL\.md/);
  for (const doc of [readmeEn, readmeZh]) {
    for (const pattern of [/https:\/\/raw\.githubusercontent\.com\/LiWithDream\/agy-studio\/main\/INSTALL\.md/, /\[INSTALL\.md\]\(\.\/INSTALL\.md\)/,
      /install\.sh/, /install\.ps1/]) match(doc, pattern);
  }
  match(readmeEn, /Paste This into Antigravity or Claude Code/); match(readmeZh, /把下面这句话发给 Antigravity 或 Claude Code/);
});

test('studio-prefs applies one-time pendingHostSeed via host setPrefValue and clears it; resetAll preserves orchestratorModel', async (t) => {
  const { createStudioPrefsRuntime } = await import('../../desktop/modules/studio-prefs.mjs');
  const hostState = { verboseConversationSteps: true, orchestratorModel: 9999 }, calls = [];
  const fakePrefStore = { getState: () => ({ getPrefValue: (k) => hostState[k], setPrefValue: async (k, v) => { hostState[k] = v; calls.push([k, v]); } }) };
  const fakeEl = { __reactFiber$seed: { return: null, dependencies: { firstContext: { memoizedValue: fakePrefStore, next: null } } } };
  const rpcCalls = [], isClearSeedRpc = (action) => action === 'studio.hostSeed.clear';
  let clearSeedCount = 0;
  const clearSeedWaiters = [];
  const waitForClearSeedCount = (target) => clearSeedCount >= target ? Promise.resolve() : new Promise((resolve) => clearSeedWaiters.push({ target, resolve }));
  const lsStore = new Map(), prevWin = globalThis.window, prevDoc = globalThis.document, prevLs = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null), setItem: (k, v) => { lsStore.set(k, String(v));
  }, removeItem: (k) => lsStore.delete(k) };
  globalThis.document = { getElementById: (id) => (id === 'root' ? fakeEl : null), querySelectorAll: (sel) => (sel === '#root *' ? [fakeEl] : []),
    documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => '', hasAttribute: () => false } };
  globalThis.window = { __ag_test_pref_store: fakePrefStore, addEventListener() {}, removeEventListener() {}, __agProjectCall: async (action) => {
    rpcCalls.push(action);
    if (isClearSeedRpc(action)) {
      clearSeedCount += 1;
      for (let i = clearSeedWaiters.length - 1; i >= 0; i -= 1) {
        if (clearSeedCount >= clearSeedWaiters[i].target) { clearSeedWaiters.splice(i, 1)[0].resolve(); }
      }
    }
    return { ok: true };
  } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let rt = null;
  let rtReload = null;
  try {
    rt = createStudioPrefsRuntime({ pendingHostSeed: { verboseConversationSteps: false, createdAt: 1700000001 } });
    const firstCleared = waitForClearSeedCount(1); t.mock.timers.tick(500); await firstCleared; equal(hostState.verboseConversationSteps, false);
    equal(lsStore.get('agy_host_seed_applied_v1'), '1700000001'); assert.ok(rpcCalls.some(isClearSeedRpc)); hostState.verboseConversationSteps = true;
    rtReload = createStudioPrefsRuntime({ pendingHostSeed: { verboseConversationSteps: false, createdAt: 1700000001 } });
    const reloadCleared = waitForClearSeedCount(2); t.mock.timers.tick(550); await reloadCleared; equal(hostState.verboseConversationSteps, true);
    await rt.resetAll(); equal(hostState.orchestratorModel, 9999);
  } finally {
    rt?.dispose?.(); rtReload?.dispose?.(); t.mock.timers.reset(); globalThis.window = prevWin; globalThis.document = prevDoc; globalThis.localStorage = prevLs;
  }
});

test('public hygiene: no personal domains in tracked Android sources or test fixtures', () => {
  const checkedPaths = [join(REPO, 'remote', 'android', 'app', 'build.gradle.kts'), join(REPO, 'remote', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    join(REPO, 'test', 'integration', 'remote-bridge-and-gateway.test.mjs'), join(REPO, 'test',
    'integration', 'remote-workbench-ui.test.mjs'), join(REPO, 'test', 'unit', 'remote-pwa-shell.test.mjs'), join(REPO, 'test', 'fixtures', 'darwin',
    'chrome-layout.json'), join(REPO, 'test', 'fixtures', 'win32', 'chrome-layout.json')];
  const personalDomain = ['agy.', 'miracle', 'li.com'].join(''), personalTenant = ['dark-unit', 'b0d1'].join('-');
  const personalRe = new RegExp(`${personalDomain.replace(/\./g, '\\.')}|${personalTenant}`, 'i');
  for (const filePath of checkedPaths) {
    const content = readFileSync(filePath, 'utf8'); equal(personalRe.test(content), false, `Personal domain found in ${path.relative(REPO, filePath)}`);
  }
});

test('pack-release extractChangelogNotes and scripts/ci/release.mjs publishGitHubRelease stay aligned for v* tags', async () => {
  const { extractChangelogNotes } = await import('../../studio/pack-release.mjs');
  const { publishGitHubRelease } = await import('../../scripts/ci/release.mjs');
  const sample = ['# Changelog', '', '## [Unreleased]', '- draft', '', '## [1.5.10] - 2026-12-01', '### Fixed', '- future patch', '', '## [1.5.1] - 2026-11-27',
    '### Fixed', '- exact target fix', '', '## [1.5.0] - 2026-11-27', '- older release'].join('\n');
  equal(extractChangelogNotes(sample, 'v1.5.1'), '### Fixed\n- exact target fix'); equal(extractChangelogNotes(sample, '1.5.10'), '### Fixed\n- future patch');
  equal(extractChangelogNotes(sample, '9.9.9'), '');
  const realChangelog = readFileSync(join(REPO, 'CHANGELOG.md'), 'utf8');
  const v151Notes = extractChangelogNotes(realChangelog, 'v1.5.1'); match(v151Notes, /chrome-geometry\.mjs/); doesNotMatch(v151Notes, /## \[1\.5\.0\]/);
  const ciTmp = fixtureDir('agy-ci-release-');
  try {
    const distDir = join(ciTmp, 'dist'), changelogPath = join(ciTmp, 'CHANGELOG.md'); mkdirSync(distDir, { recursive: true });
    const runCase = (tag, withNotes, { exists = false } = {}) => {
      const ver = tag.replace(/^v/, '');
      for (const asset of [`agy-studio-v${ver}-macos.tar.gz`, `agy-studio-v${ver}-macos.tar.gz.sha256`, `agy-studio-v${ver}-windows.zip`,
        `agy-studio-v${ver}-windows.zip.sha256`]) { writeFileSync(join(distDir, asset), 'stub\n'); }
      writeFileSync(changelogPath, withNotes ? `# Changelog\n\n## [${ver}] - 2026-12-01\n### Notes\n- test\n` : '# Changelog\n');
      const calls = [];
      let capturedNotesText = '';
      publishGitHubRelease({ tag, distDir, changelogPath, runGh: (args) => {
        calls.push(args);
        if (args[0] === 'release' && args[1] === 'view') { return { status: exists ? 0 : 1, stdout: '', stderr: '' }; }
        const nfIdx = args.indexOf('--notes-file');
        if (nfIdx !== -1 && args[nfIdx + 1]) { capturedNotesText = readFileSync(args[nfIdx + 1], 'utf8'); }
        return { status: 0, stdout: '', stderr: '' };
      } });
      return { calls, capturedNotesText };
    };
    const rcWithNotes = runCase('v2.0.0-rc.1', true);
    deepEqual(rcWithNotes.calls.map((c) => c.slice(0, 3)), [['release', 'view', 'v2.0.0-rc.1'], ['release', 'create', 'v2.0.0-rc.1']]);
    assert.ok(rcWithNotes.calls[1].includes('--notes-file')); assert.ok(rcWithNotes.calls[1].includes('--prerelease'));
    assert.ok(rcWithNotes.calls[1].includes('--latest=false')); match(rcWithNotes.capturedNotesText, /### Notes/);
    const rcExisting = runCase('v2.0.0-rc.1', true, { exists: true });
    deepEqual(rcExisting.calls.map((c) => c.slice(0, 3)), [['release', 'view', 'v2.0.0-rc.1'], ['release', 'edit', 'v2.0.0-rc.1'], ['release', 'upload',
      'v2.0.0-rc.1']]);
    assert.ok(rcExisting.calls[1].includes('--prerelease')); assert.ok(rcExisting.calls[2].includes('--clobber'));
    const betaGenNotes = runCase('v2.0.0-beta.1', false); assert.ok(betaGenNotes.calls[1].includes('--generate-notes'));
    assert.ok(betaGenNotes.calls[1].includes('--prerelease')); assert.ok(betaGenNotes.calls[1].includes('--latest=false'));
    const stableWithNotes = runCase('v2.0.0', true); assert.ok(stableWithNotes.calls[1].includes('--notes-file'));
    equal(stableWithNotes.calls[1].includes('--prerelease'), false); equal(stableWithNotes.calls[1].includes('--latest=false'), false);
    const stableExisting = runCase('v2.0.0', true, { exists: true });
    deepEqual(stableExisting.calls.map((c) => c.slice(0, 2)), [['release', 'view'], ['release', 'upload']]);
  } finally { rmSync(ciTmp, { recursive: true, force: true }); }
});

test('install.sh and install.ps1 git ls-remote stable fallback crosses major versions (1.6.0 -> 2.0.0) and excludes prereleases', () => {
  const installSh = readFileSync(join(REPO, 'install.sh'), 'utf8');
  const installPs1 = readFileSync(join(REPO, 'install.ps1'), 'utf8');
  const psMatch = installPs1.match(/\$resolverJs = @'\r?\n([\s\S]*?)\r?\n'@/); assert.ok(psMatch);
  const psResolverJs = psMatch[1].replace(/\r\n/g, '\n'), tmp = fixtureDir('agy-installer-major-');
  try {
    const bareDir = join(tmp, 'origin.git'), seedDir = join(tmp, 'seed'), cloneDir = join(tmp, 'clone');
    execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'ignore' }); execFileSync('git', ['init', '-b', 'main', seedDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Test']); execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'test@example.local']);
    const commitAndTag = (version, tag) => {
      writeFileSync(join(seedDir, 'package.json'), JSON.stringify({ name: 'agy-studio', version }) + '\n');
      execFileSync('git', ['-C', seedDir, 'add', 'package.json']); execFileSync('git', ['-C', seedDir, 'commit', '-m', `rel ${tag}`], { stdio: 'ignore' });
      execFileSync('git', ['-C', seedDir, 'tag', '-a', tag, '-m', tag]);
    };
    commitAndTag('1.6.0', 'v1.6.0'); commitAndTag('1.7.0', 'v1.7.0'); commitAndTag('2.0.0-rc.1', 'v2.0.0-rc.1'); commitAndTag('2.0.0', 'v2.0.0');
    commitAndTag('2.1.0-beta.1', 'v2.1.0-beta.1'); execFileSync('git', ['-C', bareDir, 'fetch', '--tags', seedDir, 'main:main'], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', cloneDir, 'checkout', '--detach', 'refs/tags/v1.6.0'], { stdio: 'ignore' });
    const psResolved = execFileSync(process.execPath, ['--input-type=module', '-', cloneDir, bareDir], { input: psResolverJs, env: { ...process.env,
      AGY_STUDIO_RELEASE_TAG: '' }, encoding: 'utf8' }).trim();
    equal(psResolved, 'v2.0.0');
    if (process.platform !== 'win32') {
      const shFuncMatch = installSh.match(/resolve_stable_tag\(\) \{[\s\S]*?\nEOF\r?\n\}/); assert.ok(shFuncMatch);
      const shResolved = execFileSync('bash', ['-euo', 'pipefail', '-c', `NODE_BIN="${process.execPath}"\n${shFuncMatch[0]}\nresolve_stable_tag "$1" "$2"`, '--',
        cloneDir, bareDir], { env: { ...process.env, AGY_STUDIO_RELEASE_TAG: '' }, encoding: 'utf8' }).trim();
      equal(shResolved, 'v2.0.0');
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('scripts/ci/release.mjs prunes prior superseded x.x.y patch releases on vX.Y.0 without deleting tags or minor releases', async () => {
  const { parseStableSemver, selectSupersededPatchReleases, pruneSupersededPatchReleases } = await import('../../scripts/ci/release.mjs');
  deepEqual(parseStableSemver('v2.4.0'), { major: 2, minor: 4, patch: 0 }); deepEqual(parseStableSemver('v2.4.1'), { major: 2, minor: 4, patch: 1 });
  equal(parseStableSemver('v2.5.0-rc.1'), null);
  const fixtureReleases = [{ tagName: 'v2.4.1', isDraft: false, isPrerelease: false }, { tagName: 'v2.4.0', isDraft: false, isPrerelease: false }, {
    tagName: 'v2.3.2', isDraft: false, isPrerelease: false }, { tagName: 'v2.3.0', isDraft: false, isPrerelease: false }, { tagName: 'v2.1.0', isDraft: false,
    isPrerelease: false }, { tagName: 'v2.0.2', isDraft: false, isPrerelease: false }, { tagName: 'v2.0.1', isDraft: false, isPrerelease: false }, {
    tagName: 'v2.0.0', isDraft: false, isPrerelease: false }, { tagName: 'v1.7.0', isDraft: false, isPrerelease: false }, { tagName: 'v1.5.1', isDraft: false,
    isPrerelease: false }, { tagName: 'v2.2.1-draft', isDraft: true, isPrerelease: false }, { tagName: 'v2.2.1', isDraft: true, isPrerelease: false }, {
    tagName: 'v2.1.1', isDraft: false, isPrerelease: true }];
  deepEqual(selectSupersededPatchReleases('v2.4.0', fixtureReleases), ['v2.3.2', 'v2.0.2', 'v2.0.1', 'v1.5.1']);
  deepEqual(selectSupersededPatchReleases('v2.4.1', fixtureReleases), []); deepEqual(selectSupersededPatchReleases('v2.5.0-rc.1', fixtureReleases), []);
  deepEqual(selectSupersededPatchReleases('v2.5.0', fixtureReleases), ['v2.4.1', 'v2.3.2', 'v2.0.2', 'v2.0.1', 'v1.5.1']);
  let patchCalls = 0;
  const patchRes = pruneSupersededPatchReleases({ tag: 'v2.4.1', runGh: () => { patchCalls += 1; return { status: 0, stdout: '[]', stderr: '' }; } });
  deepEqual(patchRes, { skipped: true, reason: 'not_minor_release', pruned: [], failed: [] }); equal(patchCalls, 0);
  const dryCalls = [];
  const dryRes = pruneSupersededPatchReleases({ tag: 'v2.4.0', repo: 'LiWithDream/agy-studio', dryRun: true, runGh: (args) => { dryCalls.push(args);
  return { status: 0, stdout: JSON.stringify(fixtureReleases), stderr: '' }; } });
  equal(dryCalls.length, 1);
  deepEqual(dryCalls[0], ['release', 'list', '-R', 'LiWithDream/agy-studio', '--limit', '200', '--json', 'tagName,isDraft,isPrerelease']);
  deepEqual(dryRes, { skipped: false, dryRun: true, wouldPrune: ['v2.3.2', 'v2.0.2', 'v2.0.1', 'v1.5.1'], pruned: [], failed: [] });
  const execCalls = [];
  const execRes = pruneSupersededPatchReleases({ tag: 'v2.4.0', repo: 'LiWithDream/agy-studio', runGh: (args) => {
    execCalls.push(args);
    if (args[1] === 'list') { return { status: 0, stdout: JSON.stringify(fixtureReleases), stderr: '' }; }
    equal(args.includes('--cleanup-tag'), false);
    if (args[2] === 'v2.0.2') { return { status: 1, stdout: '', stderr: 'simulated rate limit' }; }
    return { status: 0, stdout: '', stderr: '' };
  } });
  equal(execCalls.length, 5); deepEqual(execRes.pruned, ['v2.3.2', 'v2.0.1', 'v1.5.1']); equal(execRes.failed.length, 1); equal(execRes.failed[0].tag, 'v2.0.2');
});

test('maga-codex plan visibility & reconcileCodexPlugin prune behavior', (t) => {
  const defaultPlan = buildInstallPlan({ platform: 'darwin' }); expectFields(defaultPlan.options, { withRules: true, noRules: false, codexPlugin: false });
  equal(defaultPlan.plugins.default.length, 6); equal(defaultPlan.plugins.default.includes('maga-fast-io'), true);
  expectFields(defaultPlan.plugins, { optionalAvailable: [...MANAGED_PLUGINS_OPTIONAL], optionalEnabled: [] });
  const defaultText = formatInstallPlanText(defaultPlan);
  for (const pattern of [/conduct rules \(maga-fast-io\)=enabled \(default\)/, /codex plugin=off \(opt-in\)/, /maga-codex/]) match(defaultText, pattern);
  const noRulesPlan = buildInstallPlan({ platform: 'darwin', noRules: true }); expectFields(noRulesPlan.options, { withRules: false, noRules: true });
  equal(noRulesPlan.plugins.default.length, 5); equal(noRulesPlan.plugins.default.includes('maga-fast-io'), false);
  match(formatInstallPlanText(noRulesPlan), /conduct rules \(maga-fast-io\)=disabled \(--no-rules\)/);
  const enabledPlan = buildInstallPlan({ platform: 'win32', codexPluginEnabled: true }); equal(enabledPlan.options.codexPlugin, true);
  deepEqual(enabledPlan.plugins.optionalEnabled, ['maga-codex']);
  assert.ok(enabledPlan.touches.some((item) => item.id === 'optional-codex-plugin' && item.path.includes('maga-codex')));
  const tmp = makeTempDir(t, 'agy-codex-reconcile-'), pluginsDir = join(tmp, 'plugins');
  const codexHome = join(tmp, 'codex-home'); ensureDir(codexHome);
  const fakeAuthPath = join(codexHome, 'auth.json'); writeJson(fakeAuthPath, { auth_mode: 'apikey', OPENAI_API_KEY: 'test-fake-token-000' });
  const skipRes = reconcileCodexPlugin({ codexPluginEnabled: false }, { pluginsDir }); expectFields(skipRes, { ok: true, skipped: true, installed: false });
  const installRes = reconcileCodexPlugin({ codexPluginEnabled: true }, { pluginsDir }); expectFields(installRes, { ok: true, installed: true });
  equal(isCodexPluginInstalled({ pluginsDir }), true);
  const failedRemoveRes = reconcileCodexPlugin({ codexPluginEnabled: false }, { pluginsDir, syncCodexFn: () => ({ ok: false, error: 'rm_failed',
    installed: true }) });
  expectFields(failedRemoveRes, { ok: false, pruned: false }); equal(isCodexPluginInstalled({ pluginsDir }), true);
  const pruneRes = reconcileCodexPlugin({ codexPluginEnabled: false }, { pluginsDir });
  expectFields(pruneRes, { ok: true, pruned: true, installed: false, reason: 'opt_in_disabled' }); equal(isCodexPluginInstalled({ pluginsDir }), false);
  equal(fs.existsSync(fakeAuthPath), true);
});

test('statusline formats full telemetry payload and adapts to narrow terminals', async () => {
  const { formatStatusLine, stripAnsi } = await import(pathToFileURL(STATUSLINE).href);
  const payload = { model: { display_name: 'Gemini 4 Neon' }, context_window: { used_percentage: 38, context_window_size: 256000 }, vcs: { branch: 'main',
    dirty: true }, workspace: { current_dir: '/Users/dev/Anti-Claude' }, agent_state: 'working', terminal_width: 120 };
  const full = formatStatusLine(payload, { noColor: true }); equal(full, 'Gemini 4 Neon · ▓▓▓░░░░░ 38% · main* · Anti-Claude · ● Working');
  const idle = formatStatusLine({ ...payload, agent_state: 'idle' }, { noColor: true }); doesNotMatch(idle, /Idle|Working/);
  const coloredHigh = formatStatusLine({ ...payload, context_window: { used_percentage: 90 } }, { noColor: false });
  match(coloredHigh, /\x1b\[31m/);
  const narrow = formatStatusLine({ ...payload, terminal_width: 34 }, { noColor: true });
  assert.ok(stripAnsi(narrow).length <= 32, `narrow line too wide: ${narrow}`);
  for (const pattern of [/Gemini 4 Neon/, /38%/]) match(narrow, pattern);
});

test('statusline CLI process handles valid JSON and ignores malformed stdin cleanly', () => {
  const ok = spawnSync(process.execPath, [STATUSLINE], { encoding: 'utf8', input: JSON.stringify({ model: { display_name: 'Gemini 4 Neon' }, context_window: {
    used_percentage: 25 }, vcs: { branch: 'feat/cli', dirty: false }, agent_state: 'thinking' }), env: { ...process.env, NO_COLOR: '1' } });
  equal(ok.status, 0, ok.stderr); equal(ok.stdout.trim(), 'Gemini 4 Neon · ▓▓░░░░░░ 25% · feat/cli · ● Thinking');
  const bad = spawnSync(process.execPath, [STATUSLINE], { encoding: 'utf8', input: '{not valid json', env: { ...process.env, NO_COLOR: '1' } });
  expectFields(bad, { status: 0, stdout: '' });
});

test('--cli-only installs without Desktop app, configures statusLine + AGENTS.md, and rolls back cleanly', () => {
  const h = makeCliHome({ withSettings: true, withDesktop: false });
  try {
    const beforeSettings = h.read('.gemini/antigravity-cli/settings.json'), beforeAgents = h.read('.gemini/AGENTS.md');
    const inst = runCliInstall(h, ['install', '--cli-only']); equal(inst.status, 0, inst.stderr); equal(inst.out.status, 'ok', JSON.stringify(inst.out));
    equal(inst.out.mode, 'cli-only'); equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), true);
    equal(h.exists('.gemini/antigravity/theme-patch'), false);
    const settings = JSON.parse(h.read('.gemini/antigravity-cli/settings.json'));
    expectFields(settings, { model: 'Gemini 4 Neon', toolPermission: 'always-proceed' }); equal(settings.statusLine.enabled, true);
    match(settings.statusLine.command, /anti-claude-statusline\.mjs/); equal(h.read('.gemini/AGENTS.md'), beforeAgents);
    const doc = runCliInstall(h, ['doctor']); equal(doc.status, 0); equal(doc.out.mode, 'cli-only');
    expectFields(doc.out.antigravityCli, { statusLineInstalled: true, statusLineEnabled: true });
    const sync = runCliInstall(h, ['sync-upgrade']); equal(sync.status, 0, sync.stderr); equal(sync.out.mode, 'cli-only');
    const un = runCliInstall(h, ['uninstall']); equal(un.status, 0, un.stderr);
    deepEqual(JSON.parse(h.read('.gemini/antigravity-cli/settings.json')), JSON.parse(beforeSettings));
    equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), false); equal(h.read('.gemini/AGENTS.md'), beforeAgents);
    equal(h.exists('.gemini/antigravity/anti-claude'), false);
    const un2 = runCliInstall(h, ['uninstall']); equal(un2.status, 0); equal(un2.out.noop, true);
  } finally { h.cleanup(); }
});

test('--cli-only removes settings.json on uninstall if it did not exist before install', () => {
  const h = makeCliHome({ withSettings: false, withDesktop: false });
  try {
    const inst = runCliInstall(h, ['install', '--cli-only']); equal(inst.status, 0, inst.stderr); equal(h.exists('.gemini/antigravity-cli/settings.json'), true);
    const un = runCliInstall(h, ['uninstall']); equal(un.status, 0, un.stderr); equal(h.exists('.gemini/antigravity-cli/settings.json'), false);
    equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), false);
  } finally { h.cleanup(); }
});

test('desktop+cli install supports --cli and --no-cli, and respects user statusLine overrides', () => {
  const h = makeCliHome({ withSettings: true, withDesktop: true });
  try {
    const noCli = runCliInstall(h, ['install', '--no-cli']); equal(noCli.status, 0, noCli.stderr); equal(noCli.out.mode, 'desktop');
    equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), false);
    const withCli = runCliInstall(h, ['install', '--cli']); equal(withCli.status, 0, withCli.stderr); equal(withCli.out.mode, 'desktop+cli');
    equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), true);
    const customSettings = JSON.parse(h.read('.gemini/antigravity-cli/settings.json'));
    customSettings.statusLine = { type: 'command', command: '/usr/local/bin/my-statusline.sh', enabled: true };
    fs.writeFileSync(join(h.cliDir, 'settings.json'), JSON.stringify(customSettings, null, 2));
    const sync = runCliInstall(h, ['sync-upgrade']); equal(sync.status, 0, sync.stderr); equal(sync.out.cliLayer.settings.action, 'user_override_respected');
    equal(JSON.parse(h.read('.gemini/antigravity-cli/settings.json')).statusLine.command, '/usr/local/bin/my-statusline.sh');
    const un = runCliInstall(h, ['uninstall']); equal(un.status, 0, un.stderr); equal(un.out.cli.settings, 'user_override_kept');
    equal(JSON.parse(h.read('.gemini/antigravity-cli/settings.json')).statusLine.command, '/usr/local/bin/my-statusline.sh');
  } finally { h.cleanup(); }
});

test('fresh install deploys standalone user layer without mutating host config/pbtxt and uninstall removes state cleanly', () => {
  const h = makeHome({ withPreExistingUserFiles: false });
  try {
    const before = { pbtxt: h.read('.gemini/antigravity/antigravity_state.pbtxt'), configJson: h.read('.gemini/config/config.json'), agents: h.read(
      '.gemini/AGENTS.md') };
    const inst = runDesktopInstall(h, ['install']); equal(inst.status, 0, inst.stderr); equal(inst.out.status, 'ok', JSON.stringify(inst.out));
    equal(h.exists('.gemini/antigravity/theme-patch'), false); equal(fs.existsSync(h.user('config.json')), false); match(h.readUser('custom.js'), /__agyStudio/);
    equal(h.read('.gemini/antigravity/antigravity_state.pbtxt'), before.pbtxt); equal(h.read('.gemini/config/config.json'), before.configJson);
    equal(h.read('.gemini/AGENTS.md'), before.agents);
    const un = runDesktopInstall(h, ['uninstall']); equal(un.status, 0, un.stderr); equal(h.read('.gemini/antigravity/antigravity_state.pbtxt'), before.pbtxt);
    equal(h.read('.gemini/config/config.json'), before.configJson); equal(h.read('.gemini/AGENTS.md'), before.agents);
    equal(h.exists('.gemini/antigravity/anti-claude'), false);
  } finally { h.cleanup(); }
});

test('pre-existing user files are backed up on install and restored on uninstall; second uninstall is a no-op', () => {
  const h = makeHome({ withPreExistingUserFiles: true, withAllUserFiles: false });
  try {
    const beforeCss = h.readUser('custom.css'), beforeCfg = h.readUser('config.json'); runDesktopInstall(h, ['install']);
    assert.ok(fs.existsSync(h.user('custom.js')));
    const un = runDesktopInstall(h, ['uninstall']); equal(un.status, 0, un.stderr); equal(fs.existsSync(h.user('custom.js')), false);
    equal(fs.existsSync(h.user('i18n.override.json')), false); equal(h.readUser('custom.css'), beforeCss); equal(h.readUser('config.json'), beforeCfg);
    equal(h.exists('.gemini/antigravity/anti-claude/install-state.json'), false);
    const again = runDesktopInstall(h, ['uninstall']); equal(again.status, 0); equal(again.out.noop, true); equal(h.readUser('custom.css'), beforeCss);
  } finally { h.cleanup(); }
});

test('sync keeps user edits: JSON overrides survive, edited CSS is not overwritten', () => {
  const h = makeHome();
  try {
    runDesktopInstall(h, ['install']);
    const prefsPath = join(h.home, '.gemini', 'antigravity', 'anti-claude', 'studio-prefs.json');
    const prefs = JSON.stringify({ schemaVersion: 3, enabled: false, uiModules: { i18n: true } }); fs.writeFileSync(prefsPath, prefs);
    fs.appendFileSync(h.user('custom.css'), '\n/* my tweak */\n');
    const s = runDesktopInstall(h, ['sync-upgrade', '--force']); equal(s.status, 0, s.stderr); equal(fs.readFileSync(prefsPath, 'utf8'), prefs);
    equal(fs.existsSync(h.user('config.json')), false); match(h.readUser('custom.css'), /my tweak/);
    const o = runDesktopInstall(h, ['sync-upgrade', '--overwrite-local']); equal(o.status, 0); doesNotMatch(h.readUser('custom.css'), /my tweak/);
    equal(fs.readFileSync(prefsPath, 'utf8'), prefs);
    const saves = fs.readdirSync(join(h.home, '.gemini/antigravity/anti-claude/local-saves')); assert.ok(saves.some((f) => f.endsWith('custom.css')));
  } finally { h.cleanup(); }
});

test('uninstall keeps post-install edits in a saved copy', () => {
  const h = makeHome({ withPreExistingUserFiles: true });
  try {
    runDesktopInstall(h, ['install']); fs.appendFileSync(h.user('custom.css'), '\n/* edited after install */\n');
    const un = runDesktopInstall(h, ['uninstall']); equal(un.out.files.savedLocalEdits.length, 1);
    match(fs.readFileSync(un.out.files.savedLocalEdits[0], 'utf8'), /edited after install/); equal(h.readUser('custom.css'), '/* my original css */\n');
  } finally { h.cleanup(); }
});

test('background sync does not re-add a removed AGENTS.md rule or re-force step settings', () => {
  const h = makeHome();
  try {
    runDesktopInstall(h, ['install']); fs.writeFileSync(join(h.home, '.gemini/AGENTS.md'), '# my rules\n');
    fs.writeFileSync(join(h.home, '.gemini/antigravity/antigravity_state.pbtxt'), 'product_skin: PRODUCT_SKIN_NON_TECHNICAL\n');
    const s = runDesktopInstall(h, ['sync-upgrade']); equal(s.status, 0, s.stderr); doesNotMatch(h.read('.gemini/AGENTS.md'), /anti-claude|antigravity-claude-ux/);
    match(h.read('.gemini/antigravity/antigravity_state.pbtxt'), /NON_TECHNICAL/);
  } finally { h.cleanup(); }
});

test('live verify ok:false is reported as partial, not success', () => {
  const h = makeHome();
  try {
    const r = runDesktopInstall(h, ['install'], { FAKE_VERIFY_OK: '0' }); equal(r.status, 0); expectFields(r.out, { ok: false, status: 'partial' });
    equal(r.out.verify.ok, false); assert.ok(r.out.warnings.some((w) => /verify/.test(w)));
  } finally { h.cleanup(); }
});

test('pure helpers: scheduling, 3-way merge, trailing JSON, semver', async () => {
  const m = await import(pathToFileURL(INSTALL).href);
  let now = 1_700_000_000_000;
  const sync = {};
  let checks = 0;
  for (let i = 0; i < 9; i++) {
    if (m.shouldCheckRemote(sync, { now })) { checks++; sync.lastRemoteCheckAt = now; }
    sync.lastAppliedAt = now; now += 12 * 3600 * 1000;
  }
  equal(checks, 9);
  const base = { modules: { i18n: true, a: 1 }, preset: 'x' }, local = { modules: { i18n: false, a: 1 }, preset: 'x', mine: true };
  const remote = { modules: { i18n: true, a: 2, b: 3 }, preset: 'y' };
  deepEqual(m.threeWayMergeJson(base, local, remote), { modules: { i18n: false, a: 2, b: 3 }, preset: 'y', mine: true });
  deepEqual(m.parseTrailingJson('[daemon] hi\n{"x":1}\nnoise? no\n{\n  "ok": false\n}\n'), { ok: false }); assert.ok(m.compareSemver('5.4.0', '5.3.9') > 0);
  equal(m.compareSemver('5.3.0', '5.3.0'), 0);
});

test('fail-closed CSS guard blocks Studio UI mount on missing/disabled/corrupt CSS while keeping i18n working, and mounts on valid sentinel CSS', async () => {
  const { prepareRuntimeTemplate } = await import('../../core/daemon/prefs-bundle.mjs');
  const { composeStudioUserFiles, stripCssComments } = await import('../../studio/build.mjs');
  const runtimeSrc = fs.readFileSync(join(REPO, 'core', 'runtime.js'), 'utf8');
  const rawUserCss = fs.readFileSync(join(REPO, 'user', 'custom.css'), 'utf8');
  const composed = await composeStudioUserFiles({ repoRoot: REPO, allowPrebuilt: true });
  const runBootInDom = (env, bootOverrides = {}) => {
    const payload = { version: 'anti-claude-oobe-test', platform: 'darwin', enabled: true, config: { enabled: true, modules: { i18n: true, customCss: true,
      customJs: true } }, modules: { i18n: true, metrics: false, zoomShortcuts: false, customCss: true, customJs: true }, themeVars: {}, darkThemeVars: {},
      cssText: '/* base */', customCss: composed.cssText, dict: { 'New Chat': '新建对话', Automations: '自动化' }, ...bootOverrides };
    const script = prepareRuntimeTemplate(runtimeSrc, composed.jsText).replace('__AG_BOOT_PAYLOAD__', () => JSON.stringify(payload));
    return env.window.eval(script);
  };
  {
    const env = createAntigravityDom();
    try {
      runBootInDom(env, { customCss: rawUserCss }); await new Promise((r) => setTimeout(r, 40)); equal(env.window.__ag_studio_css_ready, false);
      equal(env.window.__agyStudio.studioCssReady, false); equal(env.doc.getElementById('ag-claude-sidebar-projects'), null);
      equal(Boolean(env.window.__agyStudio?.settings), false);
      const nativeRow = env.doc.getElementById('native-project-row'); assert.ok(nativeRow && nativeRow.style.display !== 'none');
      equal(env.doc.getElementById('i18n-target').textContent, '新建对话');
    } finally { env.disposeAndClose(); }
  }
  {
    const env = createAntigravityDom();
    try {
      runBootInDom(env, { config: { enabled: true, modules: { i18n: false, customCss: false, customJs: true } }, modules: { i18n: false, metrics: false,
        zoomShortcuts: false, customCss: false, customJs: true }, customCss: composed.cssText });
      await new Promise((r) => setTimeout(r, 40)); equal(env.doc.getElementById('antigravity-user-custom-style'), null);
      equal(env.window.__ag_studio_css_ready, false); equal(env.window.__agyStudio.studioCssReady, false);
      equal(env.doc.getElementById('ag-claude-sidebar-projects'), null); equal(Boolean(env.window.__agyStudio?.settings), false);
      equal(env.doc.getElementById('native-project-row').style.display, '');
    } finally { env.disposeAndClose(); }
  }
  {
    const env = createAntigravityDom();
    try {
      const corruptedCss = `/* user forgot to close this comment before AGY-STUDIO-CSS\n${stripCssComments(composed.cssBlock)}`;
      assert.ok(corruptedCss.includes('--ag-studio-css-ready')); runBootInDom(env, { customCss: corruptedCss }); await new Promise((r) => setTimeout(r, 40));
      equal(env.window.__ag_studio_css_ready, false); equal(env.window.__agyStudio.studioCssReady, false);
      equal(env.doc.getElementById('ag-claude-sidebar-projects'), null); equal(Boolean(env.window.__agyStudio?.settings), false);
    } finally { env.disposeAndClose(); }
  }
  {
    const env = createAntigravityDom();
    try {
      runBootInDom(env, { customCss: composed.cssText }); await new Promise((r) => setTimeout(r, 40)); equal(env.window.__ag_studio_css_ready, true);
      equal(env.window.__agyStudio.studioCssReady, true); equal(env.window.__ag_custom_js_mounted, true);
      equal(typeof env.window.__agyStudio?.settings?.openDrawer, 'function');
    } finally { env.disposeAndClose(); }
  }
  const stubChromiumEarlyPreload = (env) => {
    env.window.CSS = { supports: () => true };
    const origGetComputedStyle = env.window.getComputedStyle.bind(env.window);
    env.window.getComputedStyle = (el, pseudo) => {
      const style = origGetComputedStyle(el, pseudo);
      return new Proxy(style, { get(target, prop, receiver) {
        if (prop === 'getPropertyValue') { return (name) => (name === '--ag-studio-css-ready' ? '' : target.getPropertyValue(name)); }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      } });
    };
  };
  {
    const env = createAntigravityDom();
    try {
      stubChromiumEarlyPreload(env); runBootInDom(env, { customCss: composed.cssText }); await new Promise((r) => setTimeout(r, 40));
      equal(env.window.__ag_studio_css_ready, true); equal(env.window.__agyStudio.studioCssReady, true);
      equal(typeof env.window.__agyStudio?.settings?.openDrawer, 'function');
    } finally { env.disposeAndClose(); }
  }
  {
    const env = createAntigravityDom();
    try {
      stubChromiumEarlyPreload(env);
      const unclosedCommentCss = `/* unclosed comment\n${stripCssComments(composed.cssBlock)}`; runBootInDom(env, { customCss: unclosedCommentCss });
      await new Promise((r) => setTimeout(r, 40)); equal(env.window.__ag_studio_css_ready, false); equal(env.window.__agyStudio.studioCssReady, false);
      equal(Boolean(env.window.__agyStudio?.settings), false);
    } finally { env.disposeAndClose(); }
  }
  {
    const env = createAntigravityDom();
    try {
      stubChromiumEarlyPreload(env);
      const unclosedBraceCss = `.broken-user-rule { color: red;\n${composed.cssBlock}`; runBootInDom(env, { customCss: unclosedBraceCss });
      await new Promise((r) => setTimeout(r, 40)); equal(env.window.__ag_studio_css_ready, false); equal(env.window.__agyStudio.studioCssReady, false);
      equal(Boolean(env.window.__agyStudio?.settings), false);
    } finally { env.disposeAndClose(); }
  }
  {
    const env = createAntigravityDom();
    try {
      stubChromiumEarlyPreload(env);
      const detachedBody = env.doc.body; detachedBody.remove(); equal(env.doc.body, null);
      const sheetDesc = Object.getOwnPropertyDescriptor(env.window.HTMLStyleElement.prototype, 'sheet');
      assert.ok(sheetDesc && typeof sheetDesc.get === 'function');
      Object.defineProperty(env.window.HTMLStyleElement.prototype, 'sheet', { configurable: true, get() { if (!env.doc.body) return null;
      return sheetDesc.get.call(this); } });
      runBootInDom(env, { customCss: composed.cssText }); equal(env.window.__ag_studio_css_ready, false); equal(Boolean(env.window.__agyStudio?.settings), false);
      env.doc.documentElement.appendChild(detachedBody); env.window.dispatchEvent(new env.window.Event('DOMContentLoaded'));
      await new Promise((r) => setTimeout(r, 50)); equal(env.window.__ag_studio_css_ready, true); equal(env.window.__agyStudio.studioCssReady, true);
      equal(env.window.__ag_custom_js_mounted, true); equal(typeof env.window.__agyStudio?.settings?.openDrawer, 'function');
    } finally { env.disposeAndClose(); }
  }
});

test('direct install.mjs deploys full Studio JS+CSS, sync-upgrade --overwrite-local preserves Studio CSS, and uninstall --purge removes state cleanly',
  async () => {
  const { CSS_BEGIN, CSS_END, STUDIO_CSS_SENTINEL } = await import('../../studio/build.mjs');
  const h = makeSandboxHome();
  try {
    const inst = runNode(INSTALL, ['install'], h.home); equal(inst.status, 0, inst.stderr); equal(inst.out?.status, 'ok', JSON.stringify(inst.out));
    const liveJs = fs.readFileSync(join(h.userDir, 'custom.js'), 'utf8');
    const liveCss = fs.readFileSync(join(h.userDir, 'custom.css'), 'utf8'); equal(liveJs, fs.readFileSync(join(REPO, 'user', 'custom.js'), 'utf8'));
    assert.ok(liveJs.includes('__agyStudio') && liveJs.includes('studio-settings')); assert.ok(liveCss.includes(CSS_BEGIN) && liveCss.includes(CSS_END));
    assert.ok(liveCss.includes(STUDIO_CSS_SENTINEL));
    const doc = runNode(INSTALL, ['doctor'], h.home); equal(doc.status, 0, doc.stderr);
    deepEqual(doc.out?.studioBundle, { jsInjected: true, cssInjected: true, cssSentinel: true });
    fs.appendFileSync(join(h.userDir, 'custom.css'), '\n/* temp local override */\n', 'utf8');
    const sync = runNode(INSTALL, ['sync-upgrade', '--overwrite-local'], h.home); equal(sync.status, 0, sync.stderr);
    const afterSyncCss = fs.readFileSync(join(h.userDir, 'custom.css'), 'utf8'); doesNotMatch(afterSyncCss, /temp local override/);
    assert.ok(afterSyncCss.includes(CSS_BEGIN) && afterSyncCss.includes(CSS_END)); assert.ok(afterSyncCss.includes(STUDIO_CSS_SENTINEL));
    for (const aux of ['studio-prefs.json', 'daemon-options.json', 'deploy-meta.json', 'plugin-pulses.json', 'maintenance-snapshot.json', 'relaunch-intent.json',
      'pending-host-seed.json', 'quota-state.json']) { fs.writeFileSync(join(h.stateDir, aux), '{}\n'); }
    const fakePluginDir = join(h.pluginsDir, 'maga-opus-gate'); ensureDir(fakePluginDir);
    fs.writeFileSync(join(fakePluginDir, 'plugin.json'), '{"name":"maga-opus-gate"}\n');
    const un = runNode(INSTALL, ['uninstall', '--purge'], h.home); equal(un.status, 0, un.stderr); equal(un.out?.purged, true);
    for (const [input, expected] of [[join(h.stateDir, 'studio-prefs.json'), false], [join(h.stateDir, 'daemon-options.json'), false], [join(h.stateDir,
      'deploy-meta.json'), false], [h.stateDir, false], [fakePluginDir, false]]) equal(fs.existsSync(input), expected);
    equal(fs.readFileSync(join(h.home, '.gemini', 'AGENTS.md'), 'utf8'), '# user rules\n');
  } finally { h.cleanup(); }
});

test('config CLI writes only studio-prefs.json, fresh boot ignores browser caches and purge clears them', async () => {
  const { createCustomRuntime } = await import('../../desktop/core/runtime-ctx.mjs');
  const { createStudioPrefsRuntime } = await import('../../desktop/modules/studio-prefs.mjs');
  const h = makeSandboxHome();
  try {
    ensureDir(h.userDir);
    const prefsPath = join(h.stateDir, 'studio-prefs.json'), cfgPath = join(h.userDir, 'config.json');
    const disabled = runNode(STUDIO_CLI, ['config', 'set', 'enabled=false'], h.home); equal(disabled.status, 0, disabled.stderr);
    equal(disabled.out.effective.enabled, false); equal(disabled.out.effective.sources.enabled, 'studio-prefs.json'); equal(fs.existsSync(cfgPath), false);
    const setI18n = runNode(STUDIO_CLI, ['config', 'set', 'i18n', 'true'], h.home); equal(setI18n.status, 0, setI18n.stderr);
    expectFields(setI18n.out, { ok: true, key: 'i18n', value: true });
    const getI18n = runNode(STUDIO_CLI, ['config', 'get', 'i18n'], h.home); equal(getI18n.status, 0, getI18n.stderr);
    expectFields(getI18n.out, { ok: true, value: true });
    const disableCss = runNode(STUDIO_CLI, ['config', 'set', 'customCss', 'false'], h.home); equal(disableCss.status, 0, disableCss.stderr);
    expectFields(disableCss.out, { ok: true, value: false });
    assert.ok(Array.isArray(disableCss.out?.warnings) && disableCss.out.warnings.some((w) => /customCss/i.test(w)));
    const disk = JSON.parse(fs.readFileSync(prefsPath, 'utf8')); expectFields(disk, { schemaVersion: 3, enabled: false });
    expectFields(disk.uiModules, { i18n: true, customCss: false }); equal(fs.existsSync(cfgPath), false);
    const reset = runNode(STUDIO_CLI, ['config', 'reset'], h.home); equal(reset.status, 0, reset.stderr);
    equal(reset.out.effective.effectiveModules.customCss, true); equal(reset.out.effective.enabled, false);
    const badKey = runNode(STUDIO_CLI, ['config', 'get', 'nonexistentKey'], h.home); equal(badKey.status, 1);
  } finally { h.cleanup(); }
  const store = new Map(), prevLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const mockLs = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  Object.defineProperty(globalThis, 'localStorage', { value: mockLs, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} }, configurable: true,
    writable: true });
  Object.defineProperty(globalThis, 'document', { value: { documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => '',
    hasAttribute: () => false }, getElementById: () => null, querySelectorAll: () => [] }, configurable: true, writable: true });
  let prefsRt = null;
  try {
    const futureTs = Date.now() + 60_000; store.set('ag_claude_ux_modules_v1', JSON.stringify({ i18n: true, _ts: futureTs, _epoch: 'ep_pre_purge' }));
    store.set('agy_studio_prefs_cache_v1', JSON.stringify({ motionLevel: 'off', updatedAt: futureTs, _epoch: 'ep_pre_purge' }));
    const rt = createCustomRuntime({ config: { modules: { i18n: false }, uiPrefsUpdatedAt: 0, installEpoch: 'ep_post_purge' }, modules: { i18n: false,
      customCss: true, customJs: true }, studioPrefs: { installEpoch: 'ep_post_purge', freshDiskDefault: true }, studioCssReady: true });
    equal(rt.FEAT.i18n, false);
    prefsRt = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'full', updatedAt: 0, installEpoch: 'ep_post_purge', freshDiskDefault: true } });
    equal(prefsRt.get().motionLevel, 'full');
  } finally {
    prefsRt?.dispose?.();
    if (prevLs) Object.defineProperty(globalThis, 'localStorage', prevLs); else delete globalThis.localStorage;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
  }
  if (JSDOM) {
    const runtimeSrc = fs.readFileSync(join(REPO, 'core', 'runtime.js'), 'utf8'), env = createAntigravityDom();
    try {
      const agyKeys = ['ag_claude_ux_modules_v1', 'ag_claude_ux_recent_collapsed', 'ag_claude_ux_unified_recents_collapsed', 'agy_studio_prefs_cache_v1',
        'agy-capsule.effort-bar.v1', 'agy_host_seed_applied_v1'];
      for (const k of agyKeys) env.window.localStorage.setItem(k, 'stale');
      env.window.localStorage.setItem('unrelated_host_key', 'keep-me');
      const teardownPayload = { version: 'anti-claude-oobe-test', platform: 'darwin', enabled: false, config: { enabled: false, purgeLocalStorage: true },
        modules: { i18n: false, customCss: true, customJs: true }, themeVars: {}, darkThemeVars: {}, cssText: '', customCss: '', customJs: '', dict: {} };
      const script = runtimeSrc.replace('(__AG_BOOT_PAYLOAD__);', () => `(${JSON.stringify(teardownPayload)});`); env.window.eval(script);
      for (const k of agyKeys) {
        equal(env.window.localStorage.getItem(k), null, `teardown with boot.config.purgeLocalStorage=true must wipe ${k}`);
      }
      equal(env.window.localStorage.getItem('unrelated_host_key'), 'keep-me');
    } finally { env.disposeAndClose(); }
  }
});

test('runVerifyOnce and studio/cli.mjs doctor honestly surface paused, safe_mode, customCss=false, missing CSS, and needs_restart', async () => {
  const { runVerifyOnce } = await import('../../core/daemon/sync-loop.mjs');
  const { attachedTargets } = await import('../../core/daemon/env.mjs');
  const { runDoctor } = await import(pathToFileURL(STUDIO_CLI).href);
  const { CSS_BEGIN, CSS_END, STUDIO_CSS_SENTINEL } = await import('../../studio/build.mjs');
  const invokeVerify = async ({ activeConfig, evalValue }) => {
    const targetId = 'oobe-mock-page';
    let exitCode = null;
    attachedTargets.set(targetId, { hostConfirmed: true, type: 'page', ws: { close() {} }, injectNow: async () => {}, send: async () => ({ result: { result: {
      value: evalValue } } }) });
    try {
      const report = await runVerifyOnce({ _deps: { sync: async () => {}, getActiveConfig: () => activeConfig, getCachedVersion: () => 'anti-claude-test',
        sleepFn: async () => {}, retryDelayMs: 0, logFn: () => {}, exitFn: (code) => { exitCode = code; } } });
      return { report, exitCode };
    } finally { attachedTargets.delete(targetId); }
  };
  const healthyEval = { themeStyle: { present: true, length: 500 }, customStyle: { present: true, length: 2000 }, studioCssReady: true, customJsMounted: true };
  const pausedRes = await invokeVerify({ activeConfig: { enabled: false, paused: true, safeModeActive: false, modules: { customCss: true, customJs: true } },
    evalValue: healthyEval });
  equal(pausedRes.report.ok, false); equal(pausedRes.exitCode, 1);
  const safeModeRes = await invokeVerify({ activeConfig: { enabled: false, paused: false, safeModeActive: true, modules: { customCss: true, customJs: true } },
    evalValue: healthyEval });
  equal(safeModeRes.report.ok, false); equal(safeModeRes.exitCode, 1);
  const noCssModRes = await invokeVerify({ activeConfig: { enabled: true, paused: false, safeModeActive: false, modules: { customCss: false, customJs: true } },
    evalValue: { ...healthyEval, customStyle: { present: false, length: 0 }, studioCssReady: false } });
  equal(noCssModRes.report.ok, false); equal(noCssModRes.exitCode, 1);
  const cssNotReadyRes = await invokeVerify({ activeConfig: { enabled: true, paused: false, safeModeActive: false, modules: { customCss: true, customJs: true } },
    evalValue: { ...healthyEval, studioCssReady: false } });
  equal(cssNotReadyRes.report.ok, false); equal(cssNotReadyRes.exitCode, 1);
  const healthyRes = await invokeVerify({ activeConfig: { enabled: true, paused: false, safeModeActive: false, modules: { customCss: true, customJs: true } },
    evalValue: healthyEval });
  equal(healthyRes.report.ok, true); equal(healthyRes.exitCode, 0);
  const tmpDir = fixtureDir('agy-doctor-matrix-');
  try {
    const completeJs = join(tmpDir, 'complete.js'), completeCss = join(tmpDir, 'complete.css');
    const strippedCss = join(tmpDir, 'stripped.css'); fs.copyFileSync(join(REPO, 'user', 'custom.js'), completeJs);
    fs.writeFileSync(completeCss, `/* base */\n${CSS_BEGIN}\n:root { ${STUDIO_CSS_SENTINEL}: 1; }\n${CSS_END}\n`);
    fs.writeFileSync(strippedCss, '/* raw user css without studio block */\n');
    const baseHealthyOpts = { baseDoctor: { ok: true, status: 'ok', antigravityAppVersion: '1.0.0', coreEngine: { daemon: { running: true } } },
      pointsToStudio: true, daemonRunning: true, customJsPath: completeJs, customCssPath: completeCss, effectiveConfig: { enabled: true, paused: false,
      safeModeActive: false, configEnabled: true, effectiveModules: { customCss: true, customJs: true, i18n: false } }, controlState: { paused: false, safeMode: {
      active: false }, lastVerifiedHostCheck: null }, usage: { ok: true, days: [], unread: 0 }, remoteControl: { ok: true }, pluginPulses: { ok: true },
      daemonAlignedWithDeploy: true, hubDiagnostics: { liveHubs: [], staleHubs: [], dualHubConflict: false, warning: null } };
    const needsRestart = await runDoctor({ ...baseHealthyOpts, devToolsPortPresent: false });
    expectFields(needsRestart, { status: 'needs_restart', ok: false, installOk: true, liveAttached: false });
    assert.ok(needsRestart.issues.some((i) => /DevToolsActivePort/i.test(i)));
    const fullyOk = await runDoctor({ ...baseHealthyOpts, devToolsPortPresent: true });
    expectFields(fullyOk, { status: 'ok', ok: true, installOk: true, liveAttached: true, issues: [] });
    const pausedDoc = await runDoctor({ ...baseHealthyOpts, devToolsPortPresent: true, controlState: { paused: true, safeMode: { active: false },
      lastVerifiedHostCheck: null }, effectiveConfig: { ...baseHealthyOpts.effectiveConfig, enabled: false, paused: true } });
    expectFields(pausedDoc, { status: 'paused', ok: false, liveAttached: false }); assert.ok(pausedDoc.issues.some((i) => /paused/i.test(i)));
    const strippedDoc = await runDoctor({ ...baseHealthyOpts, devToolsPortPresent: true, customCssPath: strippedCss });
    expectFields(strippedDoc, { status: 'failed', ok: false, installOk: false });
    expectFields(strippedDoc.studioBundle, { cssInjected: false, cssSentinel: false });
    assert.ok(strippedDoc.issues.some((i) => /AGY-STUDIO-CSS|--ag-studio-css-ready/i.test(i)));
    const disabledCssDoc = await runDoctor({ ...baseHealthyOpts, devToolsPortPresent: true, effectiveConfig: { ...baseHealthyOpts.effectiveConfig,
      effectiveModules: { customCss: false, customJs: true, i18n: false } } });
    expectFields(disabledCssDoc, { status: 'failed', ok: false, installOk: false }); assert.ok(disabledCssDoc.issues.some((i) => /customCss/i.test(i)));
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  const h = makeSandboxHome();
  try {
    ensureDir(h.userDir);
    writeJson(join(h.stateDir, 'studio-prefs.json'), { schemaVersion: 3, enabled: true, uiModules: { customCss: true } });
    fs.copyFileSync(join(REPO, 'user', 'custom.js'), join(h.userDir, 'custom.js')); fs.writeFileSync(join(h.userDir, 'custom.css'), '/* stripped css */\n');
    writeJson(join(h.stateDir, 'daemon-options.json'), { paused: true });
    const cliPaused = runNode(STUDIO_CLI, ['doctor'], h.home); equal(cliPaused.status, 1); expectFields(cliPaused.out, { status: 'paused', ok: false });
    writeJson(join(h.stateDir, 'daemon-options.json'), { paused: false });
    const cliStripped = runNode(STUDIO_CLI, ['doctor'], h.home); equal(cliStripped.status, 1); equal(cliStripped.out?.status, 'failed');
    equal(cliStripped.out?.studioBundle?.cssInjected, false);
    assert.ok(Array.isArray(cliStripped.out?.issues) && cliStripped.out.issues.some((i) => /AGY-STUDIO-CSS/i.test(i)));
  } finally { h.cleanup(); }
});
