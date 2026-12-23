#!/usr/bin/env node
/**
 * Cross-platform prebuilt release archive smoke verification (Windows + macOS).
 * Packs into isolated temp dirs (zero repo mutations), extracts to a non-ASCII + space path,
 * and exercises installer dry-run/plan, CLI install, doctor JSON, rollback & uninstall.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDirectEntryExecution } from '../../core/daemon/env.mjs';
import { MANAGED_PLUGINS_DEFAULT, MANAGED_PLUGINS_OPTIONAL } from '../../studio/install-manifest.mjs';
import { HOOK_CORE_OUTPUTS } from '../../studio/hook-core/manifest.mjs';
import { packRelease } from '../../studio/pack-release.mjs';
import { extractTarGzArchive } from '../../studio/tar-gz.mjs';
import { verifyReleaseArchives } from './release.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..', '..');

const PLUGIN_DOCTOR_KEY = Object.freeze({
  'maga-opus-gate': 'opusGatePluginInstalled',
  'maga-auto-compact': 'autoCompactPluginInstalled',
  'maga-git-workflow': 'gitWorkflowPluginInstalled',
  'maga-anchors': 'anchorsPluginInstalled',
  'maga-fleet': 'fleetPluginInstalled',
  'maga-fast-io': 'fastIoPluginInstalled',
  'maga-codex': 'codexPluginInstalled',
  'maga-browser': 'browserPluginInstalled',
  'maga-computer-use': 'computerUsePluginInstalled',
});

const GATE_ROLES = [
  'fleet-guards', 'plan-license', 'review-gate', 'subagent-wait', 'swarm-model-guard',
];

export function assertPrebuiltDaemonAssets(prebuiltRoot, sourceRoot = REPO_ROOT) {
  if (existsSync(path.join(prebuiltRoot, 'studio', 'daemon'))) throw new Error('Unexpected legacy daemon tree');
  for (const dir of ['core/daemon/services', 'core/daemon/stores']) {
    for (const name of readdirSync(path.join(sourceRoot, dir))) {
      if (!name.endsWith('.mjs')) continue;
      const rel = path.join(dir, name);
      if (!readFileSync(path.join(prebuiltRoot, rel)).equals(readFileSync(path.join(sourceRoot, rel)))) {
        throw new Error(`Prebuilt daemon module differs from source: ${rel}`);
      }
    }
  }
}

export function assertPrebuiltPluginAssets(prebuiltRoot, sourceRoot = REPO_ROOT) {
  const desktop = readFileSync(path.join(prebuiltRoot, 'user', 'custom.js'), 'utf8');
  if (!desktop.includes('__agyStudio') || !desktop.includes('studio-settings') ||
      readFileSync(path.join(prebuiltRoot, 'studio/prebuilt/studio-entry.js'), 'utf8').trim() !== '// Desktop entry is user/custom.js') {
    throw new Error('Expected one prebuilt desktop bundle');
  }
  const bundles = HOOK_CORE_OUTPUTS;
  if (bundles.length !== 8) throw new Error(`Expected eight generated plugin bundles, found ${bundles.length}`);
  const roles = GATE_ROLES.map((role) => `studio/plugin/maga-opus-gate/hooks/roles/${role}.mjs`);
  for (const rel of [...bundles, ...roles]) {
    const installed = path.join(prebuiltRoot, rel);
    if (!existsSync(installed)) throw new Error(`Prebuilt archive is missing ${rel}`);
    if (!readFileSync(installed).equals(readFileSync(path.join(sourceRoot, rel)))) {
      throw new Error(`Prebuilt archive contents differ from source for ${rel}`);
    }
  }
}

function resolvePwshBin() {
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return probe.status === 0 ? 'pwsh' : 'powershell';
}

function runCmd(bin, args, { cwd, env, allowCodes = [0] } = {}) {
  const res = spawnSync(bin, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (!allowCodes.includes(res.status)) {
    throw new Error(
      `Command failed (${res.status}): ${bin} ${args.join(' ')}\nSTDOUT:\n${res.stdout || ''}\nSTDERR:\n${res.stderr || ''}`
    );
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function extractZipOnWin(pwshBin, archivePath, destDir) {
  const zipExpr = archivePath.replace(/'/g, "''");
  const dstExpr = destDir.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zipExpr}', '${dstExpr}')`,
  ].join('; ');
  runCmd(pwshBin, ['-NoProfile', '-Command', script]);
}

function assertPluginDoctorParity(doctorObj) {
  for (const name of MANAGED_PLUGINS_DEFAULT) {
    const key = PLUGIN_DOCTOR_KEY[name];
    if (!key) throw new Error(`Missing doctor key mapping for default plugin '${name}'`);
    if (doctorObj[key] !== true) {
      throw new Error(`Expected doctor.${key} === true for default plugin '${name}'`);
    }
  }
  for (const name of MANAGED_PLUGINS_OPTIONAL) {
    const key = PLUGIN_DOCTOR_KEY[name];
    if (!key) throw new Error(`Missing doctor key mapping for optional plugin '${name}'`);
    if (doctorObj[key] !== false) {
      throw new Error(`Expected doctor.${key} === false for optional plugin '${name}' on default install`);
    }
  }
}

export async function runPrebuiltSmoke({
  platform = process.platform,
  repoRoot = REPO_ROOT,
  verifyAllArchives = false,
} = {}) {
  const isWin = platform === 'win32';
  const targetPlatform = isWin ? 'windows' : 'macos';
  const pwshBin = isWin ? resolvePwshBin() : '';
  const rootTmp = mkdtempSync(path.join(tmpdir(), 'agy-smoke-'));
  const distDir = path.join(rootTmp, 'dist');
  const stageDir = path.join(rootTmp, 'stage');
  const unpackRoot = path.join(rootTmp, isWin ? '测试 解压 (win)' : '测试 解压 (mac)');
  const unpackHome = path.join(rootTmp, '测试 沙盒 (home)');

  try {
    if (isWin) {
      const { buildWinFilePickerPsScript, buildWinFolderPickerPsScript } = await import(
        pathToFileURL(path.join(repoRoot, 'core', 'daemon', 'projects.mjs')).href
      );
      const parseScript = [
        "$ErrorActionPreference = 'Stop'",
        `[void][scriptblock]::Create((Get-Content -LiteralPath '${path.join(repoRoot, 'install.ps1').replace(/'/g, "''")}' -Raw))`,
        `[void][scriptblock]::Create((Get-Content -LiteralPath '${path.join(repoRoot, 'uninstall.ps1').replace(/'/g, "''")}' -Raw))`,
      ].join('; ');
      runCmd(pwshBin, ['-NoProfile', '-Command', parseScript]);
      const pickerB64 = Buffer.from(
        JSON.stringify({ file: buildWinFilePickerPsScript(), folder: buildWinFolderPickerPsScript() }),
        'utf8'
      ).toString('base64');
      runCmd(pwshBin, [
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference = 'Stop'; $p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${pickerB64}')) | ConvertFrom-Json; [void][scriptblock]::Create($p.file); [void][scriptblock]::Create($p.folder)`,
      ]);
    } else {
      runCmd('bash', ['-n', 'install.sh', 'uninstall.sh'], { cwd: repoRoot });
    }

    const packed = await packRelease({
      outDir: distDir,
      stageDir,
      platform: verifyAllArchives ? 'all' : targetPlatform,
    });
    if (!packed.ok) {
      throw new Error(`packRelease failed for ${verifyAllArchives ? 'all' : targetPlatform}`);
    }
    let verifiedAssets = null;
    if (verifyAllArchives) {
      verifiedAssets = verifyReleaseArchives({ distDir, version: packed.version });
    }
    const targetArtifact =
      (packed.artifacts || []).find((a) => a.platform === targetPlatform) || { archive: packed.archive };
    const archiveToSmoke = targetArtifact.archive;
    if (!archiveToSmoke || !existsSync(archiveToSmoke)) {
      throw new Error(`packRelease missing archive for ${targetPlatform}`);
    }

    mkdirSync(unpackRoot, { recursive: true });
    mkdirSync(path.join(unpackHome, 'AppData', 'Local'), { recursive: true });
    mkdirSync(path.join(unpackHome, 'AppData', 'Roaming'), { recursive: true });
    mkdirSync(path.join(unpackHome, '.gemini', 'antigravity', 'anti-claude'), { recursive: true });

    if (isWin) {
      extractZipOnWin(pwshBin, archiveToSmoke, unpackRoot);
    } else {
      extractTarGzArchive(archiveToSmoke, unpackRoot);
    }

    const prebuiltRoot = path.join(unpackRoot, `agy-studio-v${packed.version}-${targetPlatform}`);
    assertPrebuiltDaemonAssets(prebuiltRoot, repoRoot);
    assertPrebuiltPluginAssets(prebuiltRoot, repoRoot);
    const cliPath = path.join(prebuiltRoot, 'studio', 'cli.mjs');
    if (!existsSync(cliPath)) {
      throw new Error(`Extracted prebuilt root missing studio/cli.mjs at ${cliPath}`);
    }

    const sandboxEnv = {
      ...process.env,
      // An extracted release has no Git checkout, even when TMPDIR is inside a worktree.
      GIT_CEILING_DIRECTORIES: unpackRoot,
      HOME: unpackHome,
      USERPROFILE: unpackHome,
      LOCALAPPDATA: path.join(unpackHome, 'AppData', 'Local'),
      APPDATA: path.join(unpackHome, 'AppData', 'Roaming'),
      ANTI_CLAUDE_STATE_DIR: path.join(unpackHome, '.gemini', 'antigravity', 'anti-claude'),
      ANTI_CLAUDE_NO_NETWORK: '1',
      ANTI_CLAUDE_NO_LAUNCHD: '1',
      ANTI_CLAUDE_NO_CDP: '1',
      ANTI_CLAUDE_NO_FONTS: '1',
      ANTI_CLAUDE_NO_CLI: '1',
      FAKE_VERIFY_OK: '1',
      MAGA_USE_PREBUILT: '1',
    };

    if (isWin) {
      const planOut = runCmd(pwshBin, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(prebuiltRoot, 'install.ps1'), '-Plan'], {
        cwd: prebuiltRoot,
        env: sandboxEnv,
      }).stdout;
      if (!planOut.includes('AGY Studio Install Plan (win32') || !planOut.includes('mode=prebuilt')) {
        throw new Error(`Unexpected install.ps1 -Plan output:\n${planOut}`);
      }
      const dryOut = runCmd(pwshBin, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(prebuiltRoot, 'install.ps1'), '-DryRun'], {
        cwd: prebuiltRoot,
        env: sandboxEnv,
      }).stdout;
      if (!dryOut.includes('[dry-run] os=Windows') || !dryOut.includes('[dry-run] mode=prebuilt')) {
        throw new Error(`Unexpected install.ps1 -DryRun output:\n${dryOut}`);
      }
    } else {
      const planOut = runCmd('bash', [path.join(prebuiltRoot, 'install.sh'), '--plan'], {
        cwd: prebuiltRoot,
        env: sandboxEnv,
      }).stdout;
      if (!planOut.includes('AGY Studio Install Plan (darwin') || !planOut.includes('mode=prebuilt')) {
        throw new Error(`Unexpected install.sh --plan output:\n${planOut}`);
      }
      const dryOut = runCmd('bash', [path.join(prebuiltRoot, 'install.sh'), '--dry-run'], {
        cwd: prebuiltRoot,
        env: sandboxEnv,
      }).stdout;
      if (!dryOut.includes('[dry-run] os=Darwin') || !dryOut.includes('[dry-run] mode=prebuilt')) {
        throw new Error(`Unexpected install.sh --dry-run output:\n${dryOut}`);
      }
    }

    const cliInvocationPath = isWin ? cliPath[0].toLowerCase() + cliPath.slice(1) : cliPath;
    runCmd(process.execPath, [cliInvocationPath, 'install', '--no-shortcut'], {
      cwd: prebuiltRoot,
      env: sandboxEnv,
    });

    const doctorRes = runCmd(process.execPath, [cliInvocationPath, 'doctor'], {
      cwd: prebuiltRoot,
      env: sandboxEnv,
      allowCodes: [0, 1],
    });
    const doctorObj = JSON.parse(doctorRes.stdout);
    if (!doctorObj.baseDoctor || !doctorObj.studioBundle || !doctorObj.cdpStatus) {
      throw new Error(`studio/cli.mjs doctor JSON missing expected fields: ${doctorRes.stdout}`);
    }
    if (!doctorObj.studioBundle.jsInjected || !doctorObj.studioBundle.cssInjected) {
      throw new Error('Prebuilt install did not inject studio bundle markers');
    }
    assertPluginDoctorParity(doctorObj);

    const planObj = JSON.parse(
      runCmd(process.execPath, [cliInvocationPath, 'plan', '--json'], { cwd: prebuiltRoot, env: sandboxEnv }).stdout
    );
    if (planObj.platform !== (isWin ? 'win32' : process.platform)) {
      throw new Error(`Unexpected plan platform: ${planObj.platform}`);
    }

    if (isWin) {
      const shortOut = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${cliPath}") do @echo %~sI`], {
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
      if (shortOut && existsSync(shortOut)) {
        const shortPlan = JSON.parse(
          runCmd(process.execPath, [shortOut, 'plan', '--json'], { cwd: prebuiltRoot, env: sandboxEnv }).stdout
        );
        if (shortPlan.platform !== 'win32') {
          throw new Error(`Unexpected 8.3 short path plan platform: ${shortPlan.platform}`);
        }
      }

      const fakeNodeDir = path.join(unpackRoot, 'fake node (x64)');
      mkdirSync(fakeNodeDir, { recursive: true });
      writeFileSync(path.join(fakeNodeDir, 'npm.cmd'), '@echo off\r\necho NPM_CMD_SPACE_OK\r\n', 'ascii');
      const { formatNpmExecSpec } = await import(
        pathToFileURL(path.join(prebuiltRoot, 'core', 'daemon', 'services', 'update-worker.mjs')).href
      );
      const spec = formatNpmExecSpec(path.join(fakeNodeDir, 'node.exe'), ['--version'], { platform: 'win32' });
      const npmOut = execFileSync(spec.bin, spec.args, {
        shell: spec.shell,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        encoding: 'utf8',
        windowsHide: true,
      });
      if (!npmOut.includes('NPM_CMD_SPACE_OK')) {
        throw new Error(`formatNpmExecSpec spaced+parens npm.cmd smoke failed: ${npmOut}`);
      }

      const workerPath = path.join(prebuiltRoot, 'core', 'daemon', 'services', 'update-worker.mjs');
      const lowerWorker = workerPath[0].toLowerCase() + workerPath.slice(1);
      const workerRes = runCmd(process.execPath, [lowerWorker, path.join(unpackRoot, 'missing-job.json')], {
        cwd: prebuiltRoot,
        env: sandboxEnv,
        allowCodes: [0, 1],
      });
      if (workerRes.status !== 1) {
        throw new Error(`Expected lowercase-drive update-worker missing-job exit code 1, got ${workerRes.status}`);
      }
    }

    runCmd(process.execPath, [cliInvocationPath, 'rollback'], { cwd: prebuiltRoot, env: sandboxEnv });
    const uninstOut = runCmd(process.execPath, [path.join(prebuiltRoot, 'install.mjs'), 'uninstall'], {
      cwd: prebuiltRoot,
      env: sandboxEnv,
    }).stdout;
    const uninstObj = JSON.parse(uninstOut);
    if (!uninstObj.ok) {
      throw new Error(`install.mjs uninstall did not return ok=true: ${uninstOut}`);
    }

    return {
      ok: true,
      platform: targetPlatform,
      version: packed.version,
      ...(verifiedAssets ? { verifiedReleaseAssets: verifiedAssets.map((a) => path.basename(a)) } : {}),
    };
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
}

if (isDirectEntryExecution(import.meta.url)) {
  const verifyAllArchives = process.argv.slice(2).includes('--verify-release');
  const result = await runPrebuiltSmoke({ verifyAllArchives });
  console.log(JSON.stringify(result));
}
