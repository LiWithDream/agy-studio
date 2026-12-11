# Getting Started

## Prerequisites

- **OS**: macOS (Apple Silicon / Intel) or Windows 10/11 (x64 / ARM64). Linux is not supported yet.
- **Runtime**: Node.js 22+
- **Host**: Google Antigravity Desktop 2.0 (`2.33–2.39`; daily-tested on macOS `2.39.0`)

## 1. Install with One AI Prompt (Recommended)

Paste this into Antigravity or Claude Code. It inspects your platform, installs or updates AGY Studio, and leaves your current window open:

```text
Read https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md and follow the steps to install or update AGY Studio for me.
```

## 2. Manual Install (macOS & Windows)

Run from a system terminal:

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows 10/11 PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

In proxy-restricted networks, download `agy-studio-v*-macos.tar.gz` or `agy-studio-v*-windows.zip` from [GitHub Releases](https://github.com/LiWithDream/agy-studio/releases), extract it to a permanent directory, and run `bash ./install.sh` or `powershell -ExecutionPolicy Bypass -File .\install.ps1`.

Useful install flags (full reference in [INSTALL.md](https://github.com/LiWithDream/agy-studio/blob/main/INSTALL.md)):

- `--plan` / `-Plan`: print every managed path before writing any files.
- `--with-rules` / `-WithRules`: enable the optional `maga-fast-io` rules plugin.
- `--no-auto-relaunch` / `-NoAutoRelaunch`: attach only when launched with `--remote-debugging-port=0` (or the Windows Start Menu shortcut **Antigravity (AGY Studio)**).

Verify the installation from the install folder:

```bash
node studio/cli.mjs doctor
```

Confirm `ok: true`, `daemonPointsToStudio: true`, and `studioBundle.jsInjected: true`.

## 3. First 5-Minute Tour

1. **Desktop Workbench**: Organize repos and threads in the unified sidebar and Projects overview, check live 5h/weekly quotas, context usage, cache hit rate, and `tok/s`, and customize wallpapers, translucent surfaces, and accents under **Settings → Language & Appearance → Appearance Studio**. See [Desktop Workbench](/cockpit/overview-and-dock).
2. **Parallel Branches**: Switch or spawn an isolated Git worktree from the top project/branch bar so parallel sessions stay clear of each other and `main` stays clean. Before merging, open the topbar worktree menu to verify real command exit codes, test integrity, and cross-worktree conflicts. See [Worktrees & Governance](/projects/worktrees-and-governance) and [Verify & Land](/workflows/verify-and-land).
3. **Autonomy & Evolution**: Switch between `Solo`, `Guarded`, and `Fleet` in the bottom autonomy capsule, let long sessions auto-resume and compact before prompt cache expires, bring in **Claude Opus 5.5 (High)** or local **Codex CLI** for cross-model review, and run `Learn` to distill recurring fixes into project rules. See [Autonomy & Review Gates](/workflows/autonomy-and-gates), [Parallel Subagents](/workflows/parallel-subagents), and [Working Memory & Learn](/workflows/lineage-and-learn).
4. **Remote Control**: Enable Remote Control in Settings to approve commands, inspect diffs and rendered math formulas, upload files, and steer running sessions from the Web PWA or native Android app. Pair with Tailscale or Cloudflare Access for access outside your local network. See [Remote Control](/remote/remote-control).

## 4. Toggle, Update & Uninstall

- **Toggle off / on** (temporarily return to vanilla Antigravity without touching data or preferences):

```bash
npm run studio:off
npm run studio:on
```

- **Update**: Open **AGY Studio Settings** to check for updates (manual trigger), or re-run the install command above.
- **Rollback** (remove runtime injection and managed plugins while keeping preferences):

```bash
node studio/cli.mjs rollback
```

- **Uninstall** (keeps your Antigravity conversations, `~/.gemini/AGENTS.md`, and personal settings):

```bash
# macOS
bash ./uninstall.sh
```

```powershell
# Windows PowerShell
.\uninstall.ps1
```

## 5. Runtime & Platform Status

AGY Studio runs through a local background daemon, runtime injection scripts, and standalone plugins without modifying the official Antigravity installation, so official updates continue working normally.

- **macOS**: Daily-tested on Antigravity `2.39.0` (compatible with `2.33–2.39`).
- **Windows 10/11**: Passes automated CI; not yet long-term real-machine tested.
