# AGY Studio Installation Guide

Follow this guide to install, update, or verify **AGY Studio (`agy-studio`)** on **macOS** or **Windows 10/11**.

## Pre-Flight & Guardrails

1. **Check OS**: Supports **macOS** (Apple Silicon / Intel) and **Windows 10/11** (x64 / ARM64). Do **not** run `install.sh` on Windows; Linux is not supported yet.
2. **Check Node.js**: Requires Node.js `>= 22` (`node -v`).
   - macOS: if missing or `< 22`, ask the user to install via `brew install node` (or switch via `nvm` / `fnm`).
   - Windows: if missing or `< 22`, ask the user to install via `winget install OpenJS.NodeJS.LTS`.
3. **Never Self-Terminate Antigravity**:
   - If you are executing inside **Antigravity Desktop**, **NEVER** quit, `kill`, `pkill`, `taskkill`, or relaunch `Antigravity` yourself — doing so terminates your active session mid-flight.
   - Finish installation, run `node studio/cli.mjs doctor`, and if `cdpStatus` is `"pending_restart"`, ask the user to manually quit and reopen Antigravity once.
4. **Preserve Host & User State**:
   - AGY Studio **never modifies** `/Applications/Antigravity.app`, `Antigravity.exe`, `app.asar`, `~/.gemini/config/config.json` (read-only), `~/.gemini/antigravity/antigravity_state.pbtxt` (read-only), or `~/.gemini/AGENTS.md` on fresh installs.
   - Do **not** delete existing Antigravity chats, plugins, or `~/.gemini/antigravity/anti-claude/studio-prefs.json`.
5. **Sequential Fallback Strategy**:
   - Try **Method 1 → Method 2 → Method 3** in order.
   - Stop as soon as a method exits `0`, then jump directly to **Verify & Report**.
   - If your host environment restricts running installer scripts directly, skip straight to **Method 3**.

---

## Method 1 — Standard Stable Install / Update (Preferred)

Installs or upgrades on the `stable` release channel (checks out the latest GitHub Release tag). **Do not run `git pull --ff-only` directly** — stable checkouts use detached tags; let the installer script manage channel sync. Pass `--channel edge` / `-Channel edge` only if the user explicitly asks for `main`.

### macOS

```bash
if [ -d ~/Developer/agy-studio/.git ]; then
  cd ~/Developer/agy-studio && bash ./install.sh --channel stable
elif [ -d ~/.local/share/agy-studio/.git ]; then
  cd ~/.local/share/agy-studio && bash ./install.sh --channel stable
else
  curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
fi
```

### Windows 10/11 (PowerShell)

```powershell
$dest = "$env:LOCALAPPDATA\agy-studio"
if (Test-Path (Join-Path $dest '.git')) {
  Set-Location $dest
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Channel stable
} else {
  irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
}
```

- If this succeeds (`exit 0`), jump to **Verify & Report**.
- If it fails due to missing `git`, `npm ci` / `esbuild` proxy errors, or firewall restrictions, continue to **Method 2**.

---

## Method 2 — Prebuilt Release Archive (No `git` or `npm install` Required)

The prebuilt release includes the desktop runtime, Remote PWA, and self-contained managed plugins. Both installers skip `npm` when they detect the prebuilt archive.

### macOS

```bash
(
  set -euo pipefail
  TAG="$(curl -fsSL https://api.github.com/repos/LiWithDream/agy-studio/releases/latest | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); if(d.tag_name) console.log(d.tag_name); else process.exit(1);")"
  DEST="$HOME/.local/share/agy-studio"
  if [ -d "$DEST/.git" ]; then DEST="$HOME/.local/share/agy-studio-release"; fi
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  curl -fsSL "https://github.com/LiWithDream/agy-studio/releases/download/${TAG}/agy-studio-${TAG}-macos.tar.gz" -o "$TMP/release.tar.gz"
  tar -xzf "$TMP/release.tar.gz" -C "$TMP"
  SRC="$TMP/agy-studio-${TAG}-macos"
  [ -f "$SRC/install.sh" ]
  mkdir -p "$(dirname "$DEST")"
  rm -rf "$DEST" && mv "$SRC" "$DEST"
  cd "$DEST" && bash ./install.sh
)
```

### Windows 10/11 (PowerShell)

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $tag = (Invoke-RestMethod -UseBasicParsing 'https://api.github.com/repos/LiWithDream/agy-studio/releases/latest').tag_name
  if (-not $tag) { throw 'Failed to resolve latest release tag.' }
  $dest = "$env:LOCALAPPDATA\agy-studio"
  if (Test-Path (Join-Path $dest '.git')) { $dest = "$env:LOCALAPPDATA\agy-studio-release" }
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-studio-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $zip = Join-Path $tmp 'release.zip'
    Invoke-WebRequest -UseBasicParsing "https://github.com/LiWithDream/agy-studio/releases/download/$tag/agy-studio-$tag-windows.zip" -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    $src = Join-Path $tmp "agy-studio-$tag-windows"
    if (-not (Test-Path (Join-Path $src 'install.ps1'))) { throw "Missing install.ps1 in $src" }
    Set-Location ([System.IO.Path]::GetTempPath())
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Get-ChildItem -Force $dest | Remove-Item -Recurse -Force
    Copy-Item -Path (Join-Path $src '*') -Destination $dest -Recurse -Force
    Set-Location $dest
    powershell -ExecutionPolicy Bypass -File .\install.ps1
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}
```

*(If `api.github.com` is rate-limited, download the latest `agy-studio-v*-macos.tar.gz` or `agy-studio-v*-windows.zip` from `https://github.com/LiWithDream/agy-studio/releases`, extract it, and run `bash ./install.sh` or `powershell -ExecutionPolicy Bypass -File .\install.ps1`.)*

- If this succeeds (`exit 0`), jump to **Verify & Report**.
- If this also fails (for example, network blocked or shell restricted), continue to **Method 3**.

---

## Method 3 — User Terminal Handoff (Final Fallback)

If automated installation cannot run in the current environment, print the matching command below for the user to run directly in their system terminal:

- **macOS Terminal**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
  ```
- **Windows 10/11 PowerShell**:
  ```powershell
  irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
  ```
- **Offline / Proxy Prebuilt Archive**: download `agy-studio-v*-macos.tar.gz` or `agy-studio-v*-windows.zip` from `https://github.com/LiWithDream/agy-studio/releases`, extract it, and run `bash ./install.sh` (macOS) or `powershell -ExecutionPolicy Bypass -File .\install.ps1` (Windows).

Tell the user to restart Antigravity once after installation if prompted, and note that future updates can be installed in one click from the **AGY Studio Settings drawer**.

---

## Verify & Report

Run `doctor` from the installed directory (note that `curl ... | bash` / `irm ... | iex` does not change your current shell directory; default paths are `~/Developer/agy-studio` or `~/.local/share/agy-studio` on macOS, and `$env:LOCALAPPDATA\agy-studio` on Windows, or `*-release` if Method 2 used the fallback folder):

```bash
# macOS (replace with ~/Developer/agy-studio or ~/.local/share/agy-studio-release if used)
cd ~/.local/share/agy-studio && node studio/cli.mjs doctor
```

```powershell
# Windows PowerShell (replace with "$env:LOCALAPPDATA\agy-studio-release" if used)
Set-Location "$env:LOCALAPPDATA\agy-studio"; node studio/cli.mjs doctor
```

Confirm `ok: true`, `daemonPointsToStudio: true`, and `studioBundle.jsInjected: true`, then summarize for the user:
- Installed directory path, method used, and Node.js version.
- Key `doctor` fields (`ok`, `cdpStatus`, `autoRelaunchEnabled`, `usageSummary.daysCount`, `antigravityAppExe` on Windows, any `proxyDiagnostics.hint`).
- If `cdpStatus` is `"pending_restart"` (or `restartRequired: true`), ask the user to manually quit and reopen Antigravity once (on Windows — especially with `-NoAutoRelaunch` — they can launch via the **Antigravity (AGY Studio)** Start Menu shortcut). Otherwise note that UI changes hot-reload automatically.

---

## Reference — Install Surface, Flags & Uninstall

Preview every managed path and untouched host file with zero disk changes via `node studio/cli.mjs plan` (or `install.sh --plan` / `install.ps1 -Plan`).

- **Manages only**:
  - `~/.gemini/antigravity/anti-claude/` runtime bundles, prefs, `lineage-v4/` working memory, `wallpapers/` custom appearance uploads, and local state.
  - User-level background daemon: macOS `~/Library/LaunchAgents/com.antigravity.anti-claude.daemon.plist` / Windows Scheduled Task `AGYStudioDaemon` (running headlessly via `conhost.exe --headless`, with Startup `.vbs` fallback on restricted GPOs).
  - 5 default managed plugins under `~/.gemini/config/plugins/`: `maga-opus-gate`, `maga-auto-compact`, `maga-git-workflow`, `maga-anchors` (with local `anchor_record` MCP), `maga-fleet` (plus optional opt-in `maga-fast-io` via `--with-rules` and `maga-codex` via Settings **Models & Agents** `codexPluginEnabled`, supporting dual-slot OAuth/API-Key config and never copying `~/.codex/auth.json`).
  - Optional Windows Start Menu launcher `Antigravity (AGY Studio)` (`--remote-debugging-port=0`, skip via `-NoShortcut`).
- **Never modifies**:
  - Official binaries (`/Applications/Antigravity.app`, `Antigravity.exe`, `app.asar` — `0 bytes` changed).
  - `~/.gemini/config/config.json` (strictly read-only).
  - `~/.gemini/antigravity/antigravity_state.pbtxt` (strictly read-only).
  - `~/.gemini/AGENTS.md` (untouched on fresh installs; optional `fast-io` rules install as managed plugin `maga-fast-io` via `--with-rules` / `-WithRules`, auto-migrating any legacy `agy-fast-io-pruned` block cleanly on upgrade).
  - Chat history databases (`~/.gemini/antigravity/conversations/*.db`, read-only local telemetry).

| Command / Flag | Purpose |
| :--- | :--- |
| `node studio/cli.mjs plan` / `--plan` / `-Plan` | Preview managed paths and untouched host files with zero disk changes |
| `--with-rules` / `-WithRules` | Enable the optional `maga-fast-io` rules plugin (never edits `~/.gemini/AGENTS.md`) |
| `--no-auto-relaunch` / `-NoAutoRelaunch` | Persistently disable cold-boot relaunch (attach only via shortcut / manual CDP launch; re-enable with `--auto-relaunch` / `-AutoRelaunch`) |
| `-NoShortcut` | Skip creating the Windows Start Menu shortcut |
| `--channel edge` / `-Channel edge` | Track bleeding-edge `main` instead of the latest stable Release tag |
| `node studio/cli.mjs doctor` | Verify daemon health, client attachment, plugin sync, and proxy environment |
| `node studio/cli.mjs maintain --dir .` / `--undo` | Inspect repo-scoped Workspace Hygiene or undo a recent 24h batch archive (dry-run unless `--apply`) |
| `npm run probe:live` / `npm run probe:shadow` | Run live CDP DOM/screenshot probes or read-only real-corpus shadow E2E verification |
| `bash ./uninstall.sh` / `.\uninstall.ps1` | Cleanly remove the runtime layer, managed plugins, and daemon while preserving all chats & personal settings |
