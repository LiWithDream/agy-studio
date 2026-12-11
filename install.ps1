[CmdletBinding()]
param(
  [switch]$Plan,
  [switch]$DryRun,
  [switch]$WithRules,
  [switch]$NoRules,
  [switch]$NoAutoRelaunch,
  [switch]$AutoRelaunch,
  [switch]$NoShortcut,
  [switch]$Preview,
  [switch]$Force,
  [string]$Channel = "",
  [string]$Dir = "",
  [string]$RepoUrl = "",
  [switch]$Help
)

$ScriptSource = $PSCommandPath
$ExitState = @{ Code = 0 }

try {
  & {
    param(
      [bool]$PlanArg,
      [bool]$DryRunArg,
      [bool]$WithRulesArg,
      [bool]$NoRulesArg,
      [bool]$NoAutoRelaunchArg,
      [bool]$AutoRelaunchArg,
      [bool]$NoShortcutArg,
      [bool]$PreviewArg,
      [bool]$ForceArg,
      [string]$ChannelArg,
      [string]$DirArg,
      [string]$RepoUrlArg,
      [bool]$HelpArg,
      [string]$ScriptPath,
      [hashtable]$State
    )

    $ErrorActionPreference = 'Stop'

    function Show-Usage {
      Write-Output @"
Usage: install.ps1 [options]

Options:
  -Plan            Print every path/plugin managed and never touched, without modifying files
  -DryRun          Print resolved Node binary, mode, channel, and commands without modifying files
  -Channel <name>  Release channel when syncing git clones: stable (default, latest Release tag) or edge (main)
  -Dir <path>      Target directory when cloning via irm | iex (default: %LOCALAPPDATA%\agy-studio)
  -WithRules       Enable optional fast-io rules plugin (%USERPROFILE%\.gemini\config\plugins\maga-fast-io)
  -NoRules         Disable/remove optional fast-io plugin and strip any legacy ~\.gemini\AGENTS.md block
  -NoAutoRelaunch  Persistently disable daemon cold-boot auto-relaunch (shortcut / manual CDP only)
  -AutoRelaunch    Re-enable daemon cold-boot auto-relaunch (clears a previous -NoAutoRelaunch)
  -NoShortcut      Skip creating the Start Menu "Antigravity (AGY Studio)" shortcut
  -Preview         Allow preview install from a non-main branch or linked worktree (--preview)
  -Force           Allow install from a dirty working tree (auto-stashes during channel switch)
  -RepoUrl <url>   Override repository clone URL
  -Help            Show this help message
"@
    }

    function Fail-Install([string]$Message, [int]$Code = 1) {
      $State.Code = if ($Code -gt 0) { $Code } else { 1 }
      throw $Message
    }

    function Invoke-NativeStep([string]$Label, [string]$Exe, [string[]]$CmdArgs) {
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $Exe @CmdArgs
        $rc = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $prevEap
      }
      if ($rc -ne 0) {
        Fail-Install "$Label failed with exit code $rc." $rc
      }
    }

    if ($HelpArg) {
      Show-Usage
      return
    }

    $ChannelExplicit = $false
    $ChannelRaw = ''
    if ($ChannelArg) {
      $ChannelRaw = $ChannelArg
      $ChannelExplicit = $true
    } elseif ($env:AGY_STUDIO_CHANNEL) {
      $ChannelRaw = $env:AGY_STUDIO_CHANNEL
      $ChannelExplicit = $true
    } else {
      $ChannelRaw = 'stable'
    }
    $ChannelVal = $ChannelRaw.Trim().ToLowerInvariant()
    if ($ChannelVal -ne 'stable' -and $ChannelVal -ne 'edge') {
      Show-Usage
      Fail-Install "Invalid -Channel '$ChannelRaw' (expected 'stable' or 'edge')." 2
    }

    $InstallDir = if ($DirArg) {
      $DirArg
    } elseif ($env:AGY_STUDIO_INSTALL_DIR) {
      $env:AGY_STUDIO_INSTALL_DIR
    } elseif ($env:MAGA_INSTALL_DIR) {
      $env:MAGA_INSTALL_DIR
    } else {
      $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
      Join-Path $localAppData 'agy-studio'
    }

    $EffectiveRepoUrl = if ($RepoUrlArg) {
      $RepoUrlArg
    } elseif ($env:AGY_STUDIO_REPO_URL) {
      $env:AGY_STUDIO_REPO_URL
    } elseif ($env:MAGA_REPO_URL) {
      $env:MAGA_REPO_URL
    } else {
      'https://github.com/LiWithDream/agy-studio.git'
    }

    function Get-NodeMajor([string]$BinPath) {
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        $ver = & $BinPath -p "process.versions.node.split('.')[0]" 2>$null
        if ($LASTEXITCODE -eq 0 -and $ver -match '^\d+$') {
          return [int]$ver
        }
      } catch {}
      finally {
        $ErrorActionPreference = $prevEap
      }
      return 0
    }

    function Resolve-Node22 {
      $candidates = New-Object System.Collections.Generic.List[string]
      $cmd = Get-Command node -ErrorAction SilentlyContinue
      if ($cmd -and $cmd.Source) {
        $candidates.Add($cmd.Source)
      }
      if ($env:ProgramFiles) {
        $candidates.Add((Join-Path $env:ProgramFiles 'nodejs\node.exe'))
      }
      if (${env:ProgramFiles(x86)}) {
        $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'))
      }
      if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA 'Volta\bin\node.exe'))
        $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'))
      }
      if ($env:NVM_SYMLINK) {
        $candidates.Add((Join-Path $env:NVM_SYMLINK 'node.exe'))
      }
      if ($env:APPDATA) {
        $nvmPattern = Join-Path $env:APPDATA 'nvm\*\node.exe'
        Get-ChildItem -Path $nvmPattern -ErrorAction SilentlyContinue | ForEach-Object { $candidates.Add($_.FullName) }
        $fnmStable = Join-Path $env:APPDATA 'fnm\node-versions\*\installation\node.exe'
        Get-ChildItem -Path $fnmStable -ErrorAction SilentlyContinue | ForEach-Object { $candidates.Add($_.FullName) }
      }
      if ($env:LOCALAPPDATA) {
        $fnmLocalStable = Join-Path $env:LOCALAPPDATA 'fnm\node-versions\*\installation\node.exe'
        Get-ChildItem -Path $fnmLocalStable -ErrorAction SilentlyContinue | ForEach-Object { $candidates.Add($_.FullName) }
        $fnmPattern = Join-Path $env:LOCALAPPDATA 'fnm_multishells\*\node.exe'
        Get-ChildItem -Path $fnmPattern -ErrorAction SilentlyContinue | ForEach-Object { $candidates.Add($_.FullName) }
      }
      if ($env:USERPROFILE) {
        $candidates.Add((Join-Path $env:USERPROFILE 'scoop\shims\node.exe'))
      }

      $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
      foreach ($cand in $candidates) {
        if (-not $cand -or -not $seen.Add($cand)) { continue }
        if (Test-Path -LiteralPath $cand -PathType Leaf) {
          if ((Get-NodeMajor $cand) -ge 22) {
            return $cand
          }
        }
      }
      return $null
    }

    $NodeBin = Resolve-Node22
    if (-not $NodeBin) {
      Fail-Install "Node.js >= 22 is required on Windows. Install via: winget install OpenJS.NodeJS.LTS" 1
    }

    $NodeDir = Split-Path -Parent $NodeBin
    if ($env:PATH -notlike "*$NodeDir*") {
      $env:PATH = "$NodeDir;$env:PATH"
    }

    $ScriptDir = if ($ScriptPath) { Split-Path -Parent $ScriptPath } else { "" }

    $TargetDir = ""
    if ($ScriptDir -and (Test-Path -LiteralPath (Join-Path $ScriptDir 'studio\cli.mjs') -PathType Leaf)) {
      $TargetDir = $ScriptDir
    } elseif ($ScriptPath -and (Test-Path -LiteralPath (Join-Path (Get-Location).Path 'studio\cli.mjs') -PathType Leaf)) {
      # Only trust $PWD when executed from a local file, never when piped via irm | iex.
      $TargetDir = (Get-Location).Path
    }

    if ($TargetDir) {
      $hasCustomJs = Test-Path -LiteralPath (Join-Path $TargetDir 'user\custom.js') -PathType Leaf
      $hasPrebuiltStudio = Test-Path -LiteralPath (Join-Path $TargetDir 'studio\prebuilt\studio-entry.js') -PathType Leaf
      if ($hasCustomJs -and $hasPrebuiltStudio) {
        $Mode = 'prebuilt'
      } elseif (Test-Path -LiteralPath (Join-Path $TargetDir 'node_modules\esbuild') -PathType Container) {
        $Mode = 'source'
      } else {
        $Mode = 'source-bootstrap'
      }
    } else {
      $Mode = 'remote-clone'
      $TargetDir = $InstallDir
    }

    $CliArgs = New-Object System.Collections.Generic.List[string]
    $CliArgs.Add('install')
    if ($WithRulesArg -and -not $NoRulesArg) { $CliArgs.Add('--with-rules') }
    if ($NoRulesArg) { $CliArgs.Add('--no-rules') }
    if ($NoAutoRelaunchArg) { $CliArgs.Add('--no-auto-relaunch') }
    elseif ($AutoRelaunchArg) { $CliArgs.Add('--auto-relaunch') }
    if ($NoShortcutArg) { $CliArgs.Add('--no-shortcut') }
    if ($PreviewArg) { $CliArgs.Add('--preview') }
    if ($ForceArg) { $CliArgs.Add('--force') }
    $CliArgStr = ($CliArgs.ToArray()) -join ' '

    function Resolve-StableTag([string]$GitTargetDir, [string]$RepoCloneUrl) {
      $resolverJs = @'
import { execFileSync } from 'node:child_process';

const repoUrl = process.argv[3] || '';
const ENV_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const STABLE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

const envTag = String(process.env.AGY_STUDIO_RELEASE_TAG || '').trim();
if (ENV_TAG_RE.test(envTag)) {
  process.stdout.write(`${envTag}\n`);
  process.exit(0);
}

const ghMatch = repoUrl.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
if (ghMatch && typeof fetch === 'function') {
  try {
    const apiUrl = `https://api.github.com/repos/${ghMatch[1]}/${ghMatch[2]}/releases/latest`;
    const res = await fetch(apiUrl, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agy-studio-installer' },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = await res.json();
      const tag = String(data?.tag_name || '').trim();
      if (!data?.draft && !data?.prerelease && STABLE_TAG_RE.test(tag)) {
        process.stdout.write(`${tag}\n`);
        process.exit(0);
      }
    }
  } catch {}
}

let lsOut = '';
try {
  lsOut = execFileSync('git', ['ls-remote', '--tags', '--refs', repoUrl, 'refs/tags/v*'], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
} catch {}

const parsed = [];
for (const line of lsOut.split(/\r?\n/)) {
  const m = line.trim().match(/\trefs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/);
  if (!m) continue;
  const tag = m[1];
  parsed.push({ tag, major: Number(m[2]), minor: Number(m[3]), patch: Number(m[4]) });
}
parsed.sort((a, b) => (b.major - a.major) || (b.minor - a.minor) || (b.patch - a.patch));
if (parsed[0]) {
  process.stdout.write(`${parsed[0].tag}\n`);
  process.exit(0);
}
process.exit(1);
'@
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        $resolved = $resolverJs | & $NodeBin --input-type=module - $GitTargetDir $RepoCloneUrl
        $rc = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $prevEap
      }
      if ($rc -ne 0 -or -not $resolved) {
        return ''
      }
      return ($resolved | Select-Object -Last 1).ToString().Trim()
    }

    function Sync-GitChannel([string]$GitExe, [string]$GitTargetDir, [string]$RepoCloneUrl, [string]$ChannelName) {
      $statusOut = & $GitExe -C $GitTargetDir status --porcelain
      if ($LASTEXITCODE -ne 0) {
        Fail-Install "git status failed in $GitTargetDir." $LASTEXITCODE
      }
      if ($statusOut) {
        if ($ForceArg) {
          Write-Output "Stashing local uncommitted changes in $GitTargetDir (-Force)..."
          Invoke-NativeStep 'git stash' $GitExe @('-C', $GitTargetDir, 'stash', 'push', '-u', '-m', 'agy-studio-installer-autostash')
        } else {
          Fail-Install "$GitTargetDir has local uncommitted changes. Commit/stash them or re-run with -Force." 1
        }
      }
      Invoke-NativeStep 'git fetch main' $GitExe @('-C', $GitTargetDir, 'fetch', '--prune', 'origin', 'main')
      if ($ChannelName -eq 'edge') {
        Write-Output "Switching $GitTargetDir to edge channel (origin/main)..."
        Invoke-NativeStep 'git checkout main' $GitExe @('-C', $GitTargetDir, 'checkout', '-B', 'main', 'origin/main')
      } else {
        $stableTag = Resolve-StableTag $GitTargetDir $RepoCloneUrl
        if (-not $stableTag) {
          Fail-Install "Could not resolve latest stable release tag from $RepoCloneUrl (pass -Channel edge to track main)." 1
        }
        Write-Output "Switching $GitTargetDir to stable release $stableTag..."
        $refSpec = "refs/tags/${stableTag}:refs/tags/${stableTag}"
        Invoke-NativeStep 'git fetch tag' $GitExe @('-C', $GitTargetDir, 'fetch', '--prune', 'origin', $refSpec)
        Invoke-NativeStep 'git checkout tag' $GitExe @('-C', $GitTargetDir, 'checkout', '--detach', "refs/tags/$stableTag")
      }
    }

    if ($PlanArg) {
      $cliPath = Join-Path $TargetDir 'studio\cli.mjs'
      if (Test-Path -LiteralPath $cliPath -PathType Leaf) {
        $planArgs = New-Object System.Collections.Generic.List[string]
        $planArgs.Add($cliPath)
        $planArgs.Add('plan')
        $planArgs.Add('--platform')
        $planArgs.Add('win32')
        $planArgs.Add('--channel')
        $planArgs.Add($ChannelVal)
        $planArgs.Add('--mode')
        $planArgs.Add($Mode)
        $planArgs.Add('--dir')
        $planArgs.Add($TargetDir)
        if ($WithRulesArg -and -not $NoRulesArg) { $planArgs.Add('--with-rules') }
        if ($NoRulesArg) { $planArgs.Add('--no-rules') }
        if ($NoAutoRelaunchArg) { $planArgs.Add('--no-auto-relaunch') }
        if ($NoShortcutArg) { $planArgs.Add('--no-shortcut') }
        Invoke-NativeStep 'studio/cli.mjs plan' $NodeBin ($planArgs.ToArray())
      } else {
        $fastIoText = if ($WithRulesArg -and -not $NoRulesArg) { 'enabled' } else { 'off (opt-in)' }
        $relaunchText = if ($NoAutoRelaunchArg) { 'disabled (shortcut/manual CDP only)' } else { 'enabled' }
        $shortcutText = if ($NoShortcutArg) { 'skipped' } else { 'enabled' }
        Write-Output "AGY Studio Install Plan (win32, channel=$ChannelVal, mode=$Mode)"
        Write-Output "Install directory: $TargetDir"
        Write-Output "Options: fast-io plugin=$fastIoText | codex plugin=off (opt-in) | auto-relaunch=$relaunchText | start-menu shortcut=$shortcutText"
        Write-Output ""
        Write-Output "Will create / manage:"
        Write-Output "  + %USERPROFILE%\.gemini\antigravity\anti-claude\ — AGY Studio runtime bundles (custom.js/css), prefs, and local state"
        Write-Output "  + Scheduled Task AGYStudioDaemon (Startup .vbs fallback on restricted GPOs) — User-level headless background daemon running core/daemon.mjs"
        Write-Output "  + %USERPROFILE%\.gemini\config\plugins\maga-{opus-gate,auto-compact,git-workflow,anchors,fleet}\ — 5 managed Antigravity hook/skill/agent plugins (synced idempotently)"
        if (-not $NoShortcutArg) {
          Write-Output "  + %APPDATA%\Microsoft\Windows\Start Menu\Programs\Antigravity (AGY Studio).lnk — Optional launcher shortcut passing --remote-debugging-port=0 (skip via -NoShortcut)"
        }
        if ($WithRulesArg -and -not $NoRulesArg) {
          Write-Output "  + %USERPROFILE%\.gemini\config\plugins\maga-fast-io\ — Optional fast-io & progress rhythm rules plugin (--with-rules / -WithRules)"
        }
        Write-Output ""
        Write-Output "Optional opt-in plugins (off by default):"
        $fastIoShort = if ($WithRulesArg -and -not $NoRulesArg) { 'enabled' } else { 'off' }
        Write-Output "  ? %USERPROFILE%\.gemini\config\plugins\maga-fast-io\ — Opt-in via --with-rules / -WithRules ($fastIoShort)"
        Write-Output "  ? %USERPROFILE%\.gemini\config\plugins\maga-codex\ — Opt-in via Settings (codexPluginEnabled; reuses ~/.codex/ auth without copying secrets) (off)"
        Write-Output ""
        Write-Output "Will NEVER modify:"
        Write-Output "  - /Applications/Antigravity.app · Antigravity.exe · app.asar — 0 bytes modified; official signatures and auto-updates stay intact"
        Write-Output "  - ~/.gemini/config/config.json — Strictly read-only (never writes userSettings or permission grants)"
        Write-Output "  - ~/.gemini/antigravity/antigravity_state.pbtxt — Strictly read-only on install and upgrade"
        Write-Output "  - ~/.gemini/AGENTS.md — Untouched on fresh install (optional fast-io rules install as plugin maga-fast-io; legacy block auto-stripped on upgrade/uninstall)"
        Write-Output "  - ~/.gemini/antigravity/conversations/*.db — Read-only local telemetry; zero remote upload and zero CoT exfiltration"
        Write-Output ""
        Write-Output "Runtime & restart notes:"
        Write-Output "  * Attaches to Antigravity Desktop at runtime via local CDP (--remote-debugging-port=0)."
        Write-Output "  * Cold-boot auto-relaunch only touches fresh launches (<= 35s old, graceful close) and can be disabled persistently with --no-auto-relaunch / -NoAutoRelaunch."
        Write-Output "  * Cleanly reversible anytime via bash ./uninstall.sh (macOS) or .\uninstall.ps1 (Windows)."
      }
      return
    }

    if ($DryRunArg) {
      $NodeVer = (& $NodeBin -v).Trim()
      Write-Output "[dry-run] os=Windows"
      Write-Output "[dry-run] channel=$ChannelVal"
      Write-Output "[dry-run] node=$NodeBin ($NodeVer)"
      Write-Output "[dry-run] mode=$Mode"
      Write-Output "[dry-run] targetDir=$TargetDir"
      $hasLockFile = Test-Path -LiteralPath (Join-Path $TargetDir 'package-lock.json') -PathType Leaf
      $npmBootCmd = if ($Mode -eq 'remote-clone' -or $hasLockFile) {
        'npm ci --no-audit --no-fund'
      } else {
        'npm install --no-audit --no-fund'
      }
      $channelStep = if ($ChannelVal -eq 'edge') {
        "git -C `"$TargetDir`" checkout -B main origin/main"
      } else {
        "git -C `"$TargetDir`" checkout --detach <latest-stable-tag>"
      }
      switch ($Mode) {
        'prebuilt' {
          Write-Output "[dry-run] exec: MAGA_USE_PREBUILT=1 `"$NodeBin`" studio/cli.mjs $CliArgStr"
        }
        'source' {
          Write-Output "[dry-run] exec: `"$NodeBin`" studio/cli.mjs $CliArgStr"
        }
        'source-bootstrap' {
          Write-Output "[dry-run] exec: $npmBootCmd && `"$NodeBin`" studio/cli.mjs $CliArgStr"
        }
        'remote-clone' {
          Write-Output "[dry-run] exec: git clone `"$EffectiveRepoUrl`" `"$TargetDir`" && $channelStep && cd `"$TargetDir`" && $npmBootCmd && `"$NodeBin`" studio/cli.mjs $CliArgStr"
        }
      }
      return
    }

    if ($Mode -eq 'remote-clone') {
      $gitCmd = Get-Command git -ErrorAction SilentlyContinue
      if (-not $gitCmd) {
        Fail-Install "git is required for remote install. Install via: winget install Git.Git" 1
      }
      if (Test-Path -LiteralPath (Join-Path $TargetDir '.git') -PathType Container) {
        Write-Output "Updating existing AGY Studio clone at $TargetDir..."
      } else {
        $parentDir = Split-Path -Parent $TargetDir
        if ($parentDir -and -not (Test-Path -LiteralPath $parentDir)) {
          New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
        }
        Write-Output "Cloning AGY Studio into $TargetDir..."
        Invoke-NativeStep 'git clone' $gitCmd.Source @('clone', $EffectiveRepoUrl, $TargetDir)
      }
      Sync-GitChannel $gitCmd.Source $TargetDir $EffectiveRepoUrl $ChannelVal
      $hasCustomJs = Test-Path -LiteralPath (Join-Path $TargetDir 'user\custom.js') -PathType Leaf
      $hasPrebuiltStudio = Test-Path -LiteralPath (Join-Path $TargetDir 'studio\prebuilt\studio-entry.js') -PathType Leaf
      if ($hasCustomJs -and $hasPrebuiltStudio) {
        $Mode = 'prebuilt'
      } elseif (Test-Path -LiteralPath (Join-Path $TargetDir 'node_modules\esbuild') -PathType Container) {
        $Mode = 'source'
      } else {
        $Mode = 'source-bootstrap'
      }
    } elseif ($ChannelExplicit -and (Test-Path -LiteralPath (Join-Path $TargetDir '.git') -PathType Container)) {
      $gitCmd = Get-Command git -ErrorAction SilentlyContinue
      if (-not $gitCmd) {
        Fail-Install "git is required to switch release channels. Install via: winget install Git.Git" 1
      }
      Sync-GitChannel $gitCmd.Source $TargetDir $EffectiveRepoUrl $ChannelVal
      $hasCustomJs = Test-Path -LiteralPath (Join-Path $TargetDir 'user\custom.js') -PathType Leaf
      $hasPrebuiltStudio = Test-Path -LiteralPath (Join-Path $TargetDir 'studio\prebuilt\studio-entry.js') -PathType Leaf
      if ($hasCustomJs -and $hasPrebuiltStudio) {
        $Mode = 'prebuilt'
      } elseif (Test-Path -LiteralPath (Join-Path $TargetDir 'node_modules\esbuild') -PathType Container) {
        $Mode = 'source'
      } else {
        $Mode = 'source-bootstrap'
      }
    }

    Push-Location -LiteralPath $TargetDir
    $prevPrebuilt = $env:MAGA_USE_PREBUILT
    try {
      if ($Mode -eq 'prebuilt') {
        $env:MAGA_USE_PREBUILT = '1'
        Invoke-NativeStep 'studio/cli.mjs install' $NodeBin (@('studio/cli.mjs') + $CliArgs.ToArray())
      } elseif ($Mode -eq 'source-bootstrap') {
        $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
        if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
        if (-not $npmCmd) {
          Fail-Install "npm is required to install build dependencies (esbuild)." 1
        }
        $hasLockFile = Test-Path -LiteralPath (Join-Path $TargetDir 'package-lock.json') -PathType Leaf
        $npmSub = if ($hasLockFile) { 'ci' } else { 'install' }
        Write-Output "Installing build dependencies (esbuild)..."
        Invoke-NativeStep "npm $npmSub" $npmCmd.Source @($npmSub, '--no-audit', '--no-fund')
        Invoke-NativeStep 'studio/cli.mjs install' $NodeBin (@('studio/cli.mjs') + $CliArgs.ToArray())
      } else {
        Invoke-NativeStep 'studio/cli.mjs install' $NodeBin (@('studio/cli.mjs') + $CliArgs.ToArray())
      }
    } finally {
      if ($null -eq $prevPrebuilt) {
        Remove-Item Env:MAGA_USE_PREBUILT -ErrorAction SilentlyContinue
      } else {
        $env:MAGA_USE_PREBUILT = $prevPrebuilt
      }
      Pop-Location
    }

    if ($NoAutoRelaunchArg) {
      Write-Output "Done. Auto-relaunch is disabled; launch Antigravity from the Start Menu 'Antigravity (AGY Studio)' shortcut (or with --remote-debugging-port=0). Run 'node `"$TargetDir\studio\cli.mjs`" doctor' to verify live status."
    } else {
      Write-Output "Done. Antigravity restarts once (or restart it manually once if already open) so AGY Studio can attach via CDP. Run 'node `"$TargetDir\studio\cli.mjs`" doctor' to verify live status."
    }
  } ([bool]$Plan) ([bool]$DryRun) ([bool]$WithRules) ([bool]$NoRules) ([bool]$NoAutoRelaunch) ([bool]$AutoRelaunch) ([bool]$NoShortcut) ([bool]$Preview) ([bool]$Force) $Channel $Dir $RepoUrl ([bool]$Help) $ScriptSource $ExitState
} catch {
  if ($ScriptSource) {
    [Console]::Error.WriteLine($_.Exception.Message)
    $code = if ($ExitState.Code -gt 0) { [int]$ExitState.Code } else { 1 }
    exit $code
  }
  throw
}
