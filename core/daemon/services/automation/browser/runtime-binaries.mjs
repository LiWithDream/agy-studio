/**
 * Lightweight browser runtime discovery and on-demand installer for `maga-browser`.
 * Supports `chrome-headless-shell` (preferred headless default), `lightpanda` (ultra-lightweight CDP),
 * and system `chrome`. Pure Node built-ins + L1/L0 only.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { renameWithWinRetry } from '../../../../shared/fs-atomic.mjs';

export const RUNTIME_ENGINES = Object.freeze(['chrome-headless-shell', 'lightpanda', 'chrome']);
export const DEFAULT_SLOT_MODE = 'headless';
export const DEFAULT_SLOT_ENGINE = 'auto';
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
export const MAX_IDLE_TIMEOUT_MS = 3_600_000;

export const DEFAULT_CHROME_CANDIDATES = Object.freeze({
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ],
});

const CFT_MANIFEST_URL = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
const LIGHTPANDA_URLS = Object.freeze({
  'darwin:arm64': 'https://github.com/lightpanda-io/browser/releases/download/nightly/lightpanda-aarch64-macos',
  'linux:x64': 'https://github.com/lightpanda-io/browser/releases/download/nightly/lightpanda-x86_64-linux',
  'linux:arm64': 'https://github.com/lightpanda-io/browser/releases/download/nightly/lightpanda-aarch64-linux',
});

const execFileAsyncDefault = promisify(execFile);

async function runExecFile(execFileImpl, file, args, options = {}) {
  if (execFileImpl === execFile) {
    const res = await execFileAsyncDefault(file, args, options);
    return { stdout: String(res?.stdout ?? ''), stderr: String(res?.stderr ?? '') };
  }
  if (typeof execFileImpl === 'function' && execFileImpl.length >= 4) {
    return new Promise((resolve, reject) => {
      execFileImpl(file, args, options, (err, stdout, stderr) => {
        if (err) reject(err);
        else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    });
  }
  const out = await execFileImpl(file, args, options);
  if (typeof out === 'string') return { stdout: out, stderr: '' };
  return { stdout: String(out?.stdout ?? ''), stderr: String(out?.stderr ?? '') };
}

function isExistingFile(filePath, fsImpl) {
  if (!filePath) return false;
  try {
    return fsImpl.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(names, env, platform, fsImpl) {
  const rawPath = String(env?.PATH || env?.Path || '').trim();
  if (!rawPath) return '';
  const sep = platform === 'win32' ? ';' : ':';
  for (const dir of rawPath.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = path.join(trimmed, name);
      if (isExistingFile(candidate, fsImpl)) return candidate;
    }
  }
  return '';
}

function findFileRecursive(rootDir, targetNames, fsImpl, maxDepth = 5) {
  if (!rootDir) return '';
  const nameSet = new Set(targetNames);
  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of entries) {
      const full = path.join(dir, dirent.name);
      if (dirent.isFile() && nameSet.has(dirent.name)) {
        return full;
      }
      if (dirent.isDirectory() && depth < maxDepth) {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return '';
}

function getHomeDir(env) {
  return String(env?.HOME || env?.USERPROFILE || '').trim() || os.homedir();
}

function isLightpandaSupported(platform, arch) {
  return (platform === 'darwin' && arch === 'arm64')
    || (platform === 'linux' && (arch === 'x64' || arch === 'arm64'));
}

function getCftPlatformKey(platform, arch) {
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  if (platform === 'win32') return 'win64';
  if (platform === 'linux' && arch === 'x64') return 'linux64';
  return '';
}

export function resolveRuntimeBinary({
  engine,
  stateDir = '',
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fsImpl = fs,
  explicitBinary = '',
} = {}) {
  const normalizedEngine = String(engine || '').trim();
  const explicit = String(explicitBinary || '').trim();
  const runtimesRoot = stateDir ? path.join(stateDir, 'browser-runtimes') : '';

  if (normalizedEngine === 'lightpanda') {
    if (!isLightpandaSupported(platform, arch)) {
      return {
        ok: false,
        engine: 'lightpanda',
        exePath: '',
        source: '',
        code: 'platform_unsupported',
        fallbackEngine: 'chrome-headless-shell',
        message: platform === 'win32'
          ? 'Lightpanda has no native Windows binary'
          : `Lightpanda has no native binary for ${platform}/${arch}`,
      };
    }
    if (explicit && isExistingFile(explicit, fsImpl)) {
      return { ok: true, engine: 'lightpanda', exePath: explicit, source: 'explicit' };
    }
    if (runtimesRoot) {
      const managed = path.join(runtimesRoot, 'lightpanda', 'lightpanda');
      if (isExistingFile(managed, fsImpl)) {
        return { ok: true, engine: 'lightpanda', exePath: managed, source: 'managed' };
      }
    }
    const fromPath = findInPath(['lightpanda'], env, platform, fsImpl);
    if (fromPath) {
      return { ok: true, engine: 'lightpanda', exePath: fromPath, source: 'path' };
    }
    return {
      ok: false,
      engine: 'lightpanda',
      exePath: '',
      source: '',
      code: 'not_installed',
      message: 'Lightpanda binary not found',
    };
  }

  if (normalizedEngine === 'chrome-headless-shell') {
    const names = platform === 'win32'
      ? ['chrome-headless-shell.exe', 'chrome-headless-shell']
      : ['chrome-headless-shell', 'chrome-headless-shell.exe'];
    if (explicit && isExistingFile(explicit, fsImpl)) {
      return { ok: true, engine: 'chrome-headless-shell', exePath: explicit, source: 'explicit' };
    }
    if (runtimesRoot) {
      const managedDir = path.join(runtimesRoot, 'chrome-headless-shell');
      const managed = findFileRecursive(managedDir, names, fsImpl, 5);
      if (managed) {
        return { ok: true, engine: 'chrome-headless-shell', exePath: managed, source: 'managed' };
      }
    }
    const home = getHomeDir(env);
    const cacheDirs = [
      path.join(home, 'Library', 'Caches', 'ms-playwright'),
      path.join(home, '.cache', 'ms-playwright'),
      path.join(home, '.cache', 'chrome-for-testing'),
    ];
    for (const cacheDir of cacheDirs) {
      const cached = findFileRecursive(cacheDir, names, fsImpl, 5);
      if (cached) {
        return { ok: true, engine: 'chrome-headless-shell', exePath: cached, source: 'cache' };
      }
    }
    const fromPath = findInPath(names, env, platform, fsImpl);
    if (fromPath) {
      return { ok: true, engine: 'chrome-headless-shell', exePath: fromPath, source: 'path' };
    }
    return {
      ok: false,
      engine: 'chrome-headless-shell',
      exePath: '',
      source: '',
      code: 'not_installed',
      message: 'chrome-headless-shell binary not found',
    };
  }

  if (normalizedEngine === 'chrome') {
    if (explicit && isExistingFile(explicit, fsImpl)) {
      return { ok: true, engine: 'chrome', exePath: explicit, source: 'explicit' };
    }
    const candidates = DEFAULT_CHROME_CANDIDATES[platform] || DEFAULT_CHROME_CANDIDATES.linux;
    for (const candidate of candidates) {
      if (isExistingFile(candidate, fsImpl)) {
        return { ok: true, engine: 'chrome', exePath: candidate, source: 'system' };
      }
    }
    const pathNames = platform === 'win32'
      ? ['chrome.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
    const fromPath = findInPath(pathNames, env, platform, fsImpl);
    if (fromPath) {
      return { ok: true, engine: 'chrome', exePath: fromPath, source: 'path' };
    }
    return {
      ok: false,
      engine: 'chrome',
      exePath: '',
      source: '',
      code: 'not_installed',
      message: 'Chrome executable not found',
    };
  }

  return {
    ok: false,
    engine: normalizedEngine,
    exePath: '',
    source: '',
    code: 'unknown_engine',
    message: `Unsupported browser runtime engine: ${normalizedEngine}`,
  };
}

const VALID_SLOT_ENGINES = new Set(['auto', 'chrome-headless-shell', 'chrome', 'lightpanda']);

export function normalizeSlotMode(mode) {
  return mode === 'headed' ? 'headed' : DEFAULT_SLOT_MODE;
}

export function normalizeSlotEngine(engine) {
  const val = String(engine || DEFAULT_SLOT_ENGINE).trim();
  return VALID_SLOT_ENGINES.has(val) ? val : DEFAULT_SLOT_ENGINE;
}

export function normalizeIdleTimeoutMs(ms) {
  if (ms === undefined || ms === null || ms === '') return DEFAULT_IDLE_TIMEOUT_MS;
  const num = Number(ms);
  if (!Number.isFinite(num)) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.max(0, Math.min(MAX_IDLE_TIMEOUT_MS, Math.floor(num)));
}

export function resolveSlotLaunchPlan({
  meta,
  chromeBinary = '',
  stateDir = '',
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fsImpl = fs,
  resolveSystemChrome,
} = {}) {
  const mode = normalizeSlotMode(meta?.mode);
  const engine = normalizeSlotEngine(meta?.engine);
  const explicitChrome = typeof chromeBinary === 'string' && chromeBinary.trim() ? chromeBinary.trim() : '';
  const getSystemChrome = () => (typeof resolveSystemChrome === 'function'
    ? resolveSystemChrome()
    : resolveRuntimeBinary({ engine: 'chrome', stateDir, platform, arch, env, fsImpl, explicitBinary: explicitChrome }).exePath);

  if (explicitChrome && (engine === 'auto' || engine === 'chrome')) {
    const isHeadlessShell = path.basename(explicitChrome).toLowerCase().startsWith('chrome-headless-shell');
    return {
      ok: true,
      exePath: explicitChrome,
      resolvedEngine: isHeadlessShell ? 'chrome-headless-shell' : 'chrome',
      headlessFlag: mode === 'headless' && !isHeadlessShell,
      fallbackReason: null,
    };
  }

  if (engine === 'lightpanda') {
    const lp = resolveRuntimeBinary({ engine: 'lightpanda', stateDir, platform, arch, env, fsImpl });
    if (lp.ok) {
      return { ok: true, exePath: lp.exePath, resolvedEngine: 'lightpanda', headlessFlag: false, fallbackReason: null };
    }
    if (lp.code === 'platform_unsupported') {
      const chs = resolveRuntimeBinary({ engine: 'chrome-headless-shell', stateDir, platform, arch, env, fsImpl });
      if (chs.ok) {
        return { ok: true, exePath: chs.exePath, resolvedEngine: 'chrome-headless-shell', headlessFlag: false, fallbackReason: 'platform_unsupported' };
      }
      const sysChrome = getSystemChrome();
      if (sysChrome) {
        return { ok: true, exePath: sysChrome, resolvedEngine: 'chrome', headlessFlag: true, fallbackReason: 'platform_unsupported' };
      }
    }
    return { ok: false, code: 'capability_unavailable', message: lp.message || 'Lightpanda binary not found' };
  }

  if (mode === 'headed' && engine === 'auto') {
    const sysChrome = getSystemChrome();
    if (!sysChrome) return { ok: false, code: 'capability_unavailable', message: 'Chrome executable not found' };
    return { ok: true, exePath: sysChrome, resolvedEngine: 'chrome', headlessFlag: false, fallbackReason: null };
  }

  if (engine === 'chrome-headless-shell' || (engine === 'auto' && mode === 'headless')) {
    const chs = resolveRuntimeBinary({ engine: 'chrome-headless-shell', stateDir, platform, arch, env, fsImpl });
    if (chs.ok) {
      return { ok: true, exePath: chs.exePath, resolvedEngine: 'chrome-headless-shell', headlessFlag: false, fallbackReason: null };
    }
    if (engine === 'auto') {
      const sysChrome = getSystemChrome();
      if (sysChrome) {
        return { ok: true, exePath: sysChrome, resolvedEngine: 'chrome', headlessFlag: true, fallbackReason: 'headless_shell_not_installed' };
      }
    }
    return { ok: false, code: 'capability_unavailable', message: chs.message || 'chrome-headless-shell binary not found' };
  }

  const sysChrome = getSystemChrome();
  if (!sysChrome) return { ok: false, code: 'capability_unavailable', message: 'Chrome executable not found' };
  return { ok: true, exePath: sysChrome, resolvedEngine: 'chrome', headlessFlag: mode === 'headless', fallbackReason: null };
}

export function getRuntimeStatus({
  stateDir = '',
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fsImpl = fs,
} = {}) {
  const runtimesRoot = stateDir ? path.join(stateDir, 'browser-runtimes') : '';
  const runtimes = {};
  for (const engine of RUNTIME_ENGINES) {
    runtimes[engine] = resolveRuntimeBinary({ engine, stateDir, platform, arch, env, fsImpl });
  }
  return { ok: true, platform, arch, runtimesRoot, runtimes };
}

function replaceDirAtomic(srcDir, destDir, { fsImpl, platform }) {
  const backupDir = `${destDir}.old-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  let movedOld = false;
  try {
    if (fsImpl.existsSync(destDir)) {
      renameWithWinRetry(destDir, backupDir, { platform, renameFn: (a, b) => fsImpl.renameSync(a, b) });
      movedOld = true;
    }
    renameWithWinRetry(srcDir, destDir, { platform, renameFn: (a, b) => fsImpl.renameSync(a, b) });
    if (movedOld) {
      try { fsImpl.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    }
  } catch (err) {
    if (movedOld && !fsImpl.existsSync(destDir) && fsImpl.existsSync(backupDir)) {
      try { renameWithWinRetry(backupDir, destDir, { platform, renameFn: (a, b) => fsImpl.renameSync(a, b) }); } catch {}
    }
    throw err;
  }
}

export async function installRuntimeBinary({
  engine,
  stateDir,
  platform = process.platform,
  arch = process.arch,
  fetchImpl = globalThis.fetch,
  execFileImpl = execFile,
  fsImpl = fs,
} = {}) {
  const normalizedEngine = String(engine || '').trim();
  if (!stateDir) {
    return { ok: false, engine: normalizedEngine, code: 'invalid_state_dir', message: 'stateDir is required' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, engine: normalizedEngine, code: 'fetch_unavailable', message: 'fetch implementation unavailable' };
  }

  const runtimesRoot = path.join(stateDir, 'browser-runtimes');
  const tmpRoot = path.join(runtimesRoot, '.tmp');
  const nonce = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  if (normalizedEngine === 'lightpanda') {
    if (platform === 'win32') {
      return {
        ok: false,
        engine: 'lightpanda',
        code: 'platform_unsupported',
        fallbackEngine: 'chrome-headless-shell',
        message: 'Lightpanda has no native Windows binary; use chrome-headless-shell instead',
      };
    }
    const url = LIGHTPANDA_URLS[`${platform}:${arch}`];
    if (!url) {
      return {
        ok: false,
        engine: 'lightpanda',
        code: 'platform_unsupported',
        fallbackEngine: 'chrome-headless-shell',
        message: `Lightpanda has no native binary for ${platform}/${arch}; use chrome-headless-shell instead`,
      };
    }
    const resp = await fetchImpl(url);
    if (!resp?.ok) {
      return { ok: false, engine: 'lightpanda', code: 'download_failed', message: `Failed to download Lightpanda (${resp?.status || 'error'})` };
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    const destDir = path.join(runtimesRoot, 'lightpanda');
    const destPath = path.join(destDir, 'lightpanda');
    const tmpFile = path.join(destDir, `.lightpanda.tmp-${nonce}`);
    fsImpl.mkdirSync(destDir, { recursive: true, mode: 0o755 });
    try {
      fsImpl.writeFileSync(tmpFile, buf, { mode: 0o755 });
      try { fsImpl.chmodSync(tmpFile, 0o755); } catch {}
      renameWithWinRetry(tmpFile, destPath, { platform, renameFn: (a, b) => fsImpl.renameSync(a, b) });
    } catch (err) {
      try { fsImpl.rmSync(tmpFile, { force: true }); } catch {}
      throw err;
    }
    return { ok: true, engine: 'lightpanda', exePath: destPath };
  }

  if (normalizedEngine === 'chrome-headless-shell') {
    const cftPlatform = getCftPlatformKey(platform, arch);
    if (!cftPlatform) {
      return {
        ok: false,
        engine: 'chrome-headless-shell',
        code: 'platform_unsupported',
        message: `chrome-headless-shell download unsupported for ${platform}/${arch}`,
      };
    }
    const manifestResp = await fetchImpl(CFT_MANIFEST_URL);
    if (!manifestResp?.ok) {
      return {
        ok: false,
        engine: 'chrome-headless-shell',
        code: 'manifest_fetch_failed',
        message: `Failed to fetch Chrome for Testing manifest (${manifestResp?.status || 'error'})`,
      };
    }
    const manifest = await manifestResp.json();
    const stable = manifest?.channels?.Stable;
    const version = String(stable?.version || '').trim();
    const downloads = stable?.downloads?.['chrome-headless-shell'];
    const match = Array.isArray(downloads) ? downloads.find((d) => d?.platform === cftPlatform && d?.url) : null;
    if (!match?.url) {
      return {
        ok: false,
        engine: 'chrome-headless-shell',
        code: 'download_not_found',
        message: `No chrome-headless-shell download found for ${cftPlatform}`,
      };
    }

    fsImpl.mkdirSync(tmpRoot, { recursive: true, mode: 0o755 });
    const zipPath = path.join(tmpRoot, `chs-${nonce}.zip`);
    const extractDir = path.join(tmpRoot, `chs-${nonce}`);
    try {
      const zipResp = await fetchImpl(match.url);
      if (!zipResp?.ok) {
        return {
          ok: false,
          engine: 'chrome-headless-shell',
          code: 'download_failed',
          message: `Failed to download chrome-headless-shell (${zipResp?.status || 'error'})`,
        };
      }
      fsImpl.writeFileSync(zipPath, Buffer.from(await zipResp.arrayBuffer()));
      fsImpl.mkdirSync(extractDir, { recursive: true, mode: 0o755 });
      if (platform === 'win32') {
        const hasNonAsciiPath = /[^\x00-\x7F]/.test(zipPath) || /[^\x00-\x7F]/.test(extractDir);
        let extracted = false;
        if (!hasNonAsciiPath) {
          try {
            await runExecFile(execFileImpl, 'tar.exe', ['-xf', zipPath, '-C', extractDir], {
              windowsHide: true,
              timeout: 120_000,
            });
            extracted = true;
          } catch {}
        }
        if (!extracted) {
          fsImpl.rmSync(extractDir, { recursive: true, force: true });
          fsImpl.mkdirSync(extractDir, { recursive: true, mode: 0o755 });
          const srcExpr = zipPath.replace(/'/g, "''");
          const dstExpr = extractDir.replace(/'/g, "''");
          const psScript = [
            "$ErrorActionPreference = 'Stop'",
            'Add-Type -AssemblyName System.IO.Compression.FileSystem',
            `[System.IO.Compression.ZipFile]::ExtractToDirectory('${srcExpr}', '${dstExpr}')`,
          ].join('; ');
          await runExecFile(execFileImpl, 'powershell.exe', ['-NoProfile', '-Command', psScript], {
            windowsHide: true,
            timeout: 120_000,
          });
        }
      } else {
        await runExecFile(execFileImpl, 'unzip', ['-q', '-o', zipPath, '-d', extractDir], {
          windowsHide: true,
          timeout: 120_000,
        });
      }

      const binNames = platform === 'win32'
        ? ['chrome-headless-shell.exe', 'chrome-headless-shell']
        : ['chrome-headless-shell', 'chrome-headless-shell.exe'];
      const extractedExe = findFileRecursive(extractDir, binNames, fsImpl, 5);
      if (!extractedExe) {
        return {
          ok: false,
          engine: 'chrome-headless-shell',
          code: 'binary_missing_after_extract',
          message: 'chrome-headless-shell executable not found in extracted archive',
        };
      }
      if (platform !== 'win32') {
        try { fsImpl.chmodSync(extractedExe, 0o755); } catch {}
      }

      const destDir = path.join(runtimesRoot, 'chrome-headless-shell');
      replaceDirAtomic(extractDir, destDir, { fsImpl, platform });
      const finalExe = findFileRecursive(destDir, binNames, fsImpl, 5);
      return { ok: true, engine: 'chrome-headless-shell', version, exePath: finalExe };
    } finally {
      try { fsImpl.rmSync(zipPath, { force: true }); } catch {}
      try { fsImpl.rmSync(extractDir, { recursive: true, force: true }); } catch {}
    }
  }

  return {
    ok: false,
    engine: normalizedEngine,
    code: 'unsupported_install_engine',
    message: `Automatic install is unsupported for engine: ${normalizedEngine}`,
  };
}
