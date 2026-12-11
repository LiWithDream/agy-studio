# Getting Started

Requirements: **macOS** (Apple Silicon / Intel) or **Windows 10/11** (x64 / ARM64), **Node.js ≥ 22**, and **Google Antigravity Desktop 2.0** (`2.33–2.39` baseline; live-verified on macOS `2.39.0`). Linux is not supported.

## 1. Install or Update

### Option A: Let Your Agent Run `INSTALL.md`

Paste this prompt into Antigravity or Claude Code. It inspects your platform, prints an install plan, and leaves the current window open:

```text
Read https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md and follow it to install or update AGY Studio for me.
```

### Option B: Terminal One-Liner or Prebuilt Archive

Run from a system terminal:

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows 10/11 PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

For proxy-restricted environments, download `agy-studio-v*-macos.tar.gz` or `agy-studio-v*-windows.zip` from [GitHub Releases](https://github.com/LiWithDream/agy-studio/releases), extract it to a permanent folder, and run `bash ./install.sh` or `powershell -ExecutionPolicy Bypass -File .\install.ps1`.

Common install flags (all documented in [INSTALL.md](https://github.com/LiWithDream/agy-studio/blob/main/INSTALL.md)):
- `--plan` / `-Plan`: preview every target path with zero file writes.
- `--with-rules` / `-WithRules`: enable the optional `maga-fast-io` rules plugin.
- `--no-auto-relaunch` / `-NoAutoRelaunch`: attach only when launched with `--remote-debugging-port=0` (or the Windows Start Menu shortcut **Antigravity (AGY Studio)**).

Verify health anytime from the install folder:

```bash
node studio/cli.mjs doctor
```

Confirm `ok: true`, `daemonPointsToStudio: true`, and `studioBundle.jsInjected: true`.

---

## 2. First 10-Minute Workflow

1. **Check context, quotas & appearance**: Open the right Overview pane to see cache hit rate, context used, and whether your **Gemini**, **Claude**, and optional **Codex** 5h/weekly bars are ahead or behind the elapsed time-window tick. Customize wallpapers, blur, radius scale, and accent palettes anytime under **Settings → Language & Appearance → Appearance Studio**.
2. **Isolate tasks by Worktree**: Open the persistent project/branch bar at the top of a conversation and switch or spawn a linked Git worktree before editing code.
3. **Verify & Land cleanly**: Once subagents or edits settle, open the topbar worktree menu (`#agy-wt-menu`) to review the real executed test status, check cross-worktree collisions, and merge to `main`.
4. **Preserve anchors across compactions & handoffs**: `maga-anchors` records trajectory-verified user vetoes, falsified dead-ends, and locked metrics via `anchor_record`, automatically re-anchoring them after compaction and carrying verified working memory into continuation windows via the composer-top **Autonomy** capsule.

---

## 3. Updates, Pause, Rollback & Uninstall

- **Self-Update**: Open the **AGY Studio Settings** drawer and check for updates (manual trigger; no silent background auto-updater).
- **Pause & Resume**: Disable UI injection temporarily without touching your data or plugins:
  ```bash
  npm run studio:off
  npm run studio:on
  ```
- **Rollback**: Remove injected JS/CSS blocks and managed plugins while keeping preferences:
  ```bash
  node studio/cli.mjs rollback
  ```
- **Full Uninstall**: Preserves your Antigravity conversations, `~/.gemini/AGENTS.md`, and personal settings:
  ```bash
  # macOS
  bash ./uninstall.sh
  ```
  ```powershell
  # Windows
  .\uninstall.ps1
  ```
