<p align="center"><img src="./docs/images/icons/hero-emblem.png" width="96" alt="AGY Studio"></p>

<h1 align="center">AGY Studio</h1>

<p align="center">Enhanced desktop workbench for Google Antigravity Desktop (macOS &amp; Windows).</p>

<p align="center">
  <strong>English</strong> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="https://liwithdream.github.io/agy-studio/">Docs</a> ·
  <a href="./INSTALL.md">Install Guide</a>
</p>

---

Gemini 4 is a seriously capable model, but the official Antigravity client and engineering tooling haven't caught up. If you're used to Claude Code or Codex, you feel the gap immediately.

AGY Studio redesigns Antigravity's desktop experience and engineering workflow around four core areas:

- **[Desktop Workbench](#desktop-workbench)** — Keep dozens of repos and conversations organized, see remaining quotas, context, cache hit rate, and token speed at a glance, and customize the interface to your taste.
- **[Parallel Branches](#parallel-branches)** — Run multiple sessions against the same repo in isolated Git worktrees, with automatic log-based verification and conflict checks before merging.
- **[Autonomy and Evolution](#autonomy-and-evolution)** — Auto-resume interrupted runs, compact before prompt cache expires while keeping your decisions intact, bring in Opus or Codex for cross-model review, and feed recurring lessons back into project rules.
- **[Remote Control](#remote-control)** — Step away from your desk without pausing long jobs: approve commands, inspect diffs and math formulas, and steer sessions from your phone or tablet.

![Vanilla Antigravity vs AGY Studio](./docs/images/compare-vanilla-vs-studio-v2.webp)

## Desktop Workbench

AGY Studio reworks the main interface so multi-repo switching, live status, model controls, and visual customization fit together naturally for heavy daily use.

### Multi-Project Organization

Keep multiple repositories and dozens of threads organized in a unified sidebar and Projects overview. The top bar displays the active project, branch, and thread title so switching context stays effortless.

![Projects Overview](./docs/images/projects-hub-v2.png)

### Quotas & Live Telemetry

5-hour and weekly remaining quotas stay visible in the main view and quota popover, alongside real-time context usage, prompt cache hit rate, cumulative output, compaction count, generation speed (`tok/s`), and time-to-first-token (TTFT).

### Streamlined Controls

The model menu brings the Orchestrator toggle and effort slider into one picker, lets you hide unused models, and remembers reasoning effort per model family.

![Streamlined Model Menu](./docs/images/demo-model-menu-v2.webp)

Conversation ergonomics are tightened as well: a pinned step-plan bar sits right above the composer, active tool calls and long code blocks auto-collapse, and sent messages can be edited and resent in place.

### Customizable Interface

Shape the workspace to match your preferences with the built-in Appearance Studio: choose from built-in wallpapers or drag, paste, or upload your own, combine translucent surfaces, accent themes, and corner styles, and reset anytime. Full Simplified Chinese localization and independent CJK/Latin font sizing are also built in.

![Appearance Studio Live Customization](./docs/images/demo-appearance-v2.webp)

More in the docs: [Cockpit & Dock](https://liwithdream.github.io/agy-studio/cockpit/overview-and-dock)

## Parallel Branches

AGY Studio lets you work on multiple branches concurrently and automates verification before anything lands.

### One Worktree per Session

Each session automatically gets its own Git worktree so parallel edits against the same repository never collide and `main` stays clean. Protection rules can be set per repo: observe only, protect `main`, or require worktrees for all changes.

![Git Worktree per Session](./docs/images/demo-git-worktree-v2.webp)

### Automatic Verification Before Merge

Before unlocking the merge button to `main`, the top bar runs three checks:

1. **Real exit-code check**: reads local command execution logs directly to verify actual exit statuses.
2. **Test integrity check**: detects deleted tests or newly added `skip` markers in the diff.
3. **Parallel conflict scan**: checks sibling active worktrees in the same repository to flag overlapping files upfront.

![Pre-Merge Verification](./docs/images/demo-verify-land-v2.webp)

When opening a PR, copy a structured Markdown change summary in one click. The overview page also lets you clean up stale sessions and merged orphan worktrees per repo.

More in the docs: [Verify & Land](https://liwithdream.github.io/agy-studio/workflows/verify-and-land) · [Worktrees & Governance](https://liwithdream.github.io/agy-studio/projects/worktrees-and-governance)

## Autonomy and Evolution

For large refactors and overnight runs, AGY Studio keeps long sessions steady, adds cross-model review, and turns repeated fixes into durable project rules.

### Reliable Long-Running Sessions

- **Auto-resume**: detects interrupted streams or timeouts and continues automatically.
- **Cache-aware compaction**: compacts before prompt cache expires when context approaches high water or enters a long wait.
- **Persistent working memory**: decisions, ruled-out paths, and key metrics carry across multiple compactions so you don't repeat yourself.

### Cross-Model Review & Autonomy Modes

Call in **Claude Opus 5.5 (High)** or local **Codex CLI** for cross-model review on plans, high-risk diffs, or releases. Once local Codex CLI is connected, its remaining quota appears alongside your existing quotas in the main view.

Switch between three autonomy presets from the bottom bar:

- `Solo`: minimal prompts for freeform exploration and writing.
- `Guarded` *(default)*: day-to-day guardrails that notify without interrupting.
- `Fleet`: built for unattended multi-repo runs with automatic compaction and end-of-task verification.

![Autonomy Presets](./docs/images/demo-autonomy-capsule-v2.webp)

### Parallel Subagents & Rule Distillation

Split complex work across `scout` (research), `worker` (coding), `runner` (test loops), and `verifier` (independent checks). Search dumps and test logs stay inside subagents instead of crowding your main context, with live progress shown in the bottom bar.

Use `Learn` to distill recurring fixes and conventions across sessions back into project rules.

More in the docs: [Parallel Subagents](https://liwithdream.github.io/agy-studio/workflows/parallel-subagents) · [Working Memory & Hygiene](https://liwithdream.github.io/agy-studio/workflows/lineage-and-learn)

## Remote Control

Leave long tasks or experiments running and check in from anywhere. Approve blocked commands, send follow-up instructions, upload files, and review diffs and commits from your phone or tablet. Math formulas render natively so experimental results are easy to read on the go.

![Remote Control on Mobile](./docs/images/demo-remote-phone-v2.png)

Two clients are included:

- **Web PWA**: 3-column remote workbench on desktop and tablet screens, responsive on phones.
- **Native Android app**: supports background keep-alive and push notifications.

Enable it in Settings and pair with Tailscale or Cloudflare Access for remote access outside your local network.

More in the docs: [Remote Control](https://liwithdream.github.io/agy-studio/remote/remote-control)

## Quick Start

Requirements: macOS or Windows 10/11 (Linux is not supported yet), Node.js 22+, and Google Antigravity Desktop 2.0.

**Paste This into Antigravity or Claude Code (Recommended)**:

```text
Read https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md and follow the steps to install or update AGY Studio for me.
```

**Manual install**:

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

Toggle or uninstall anytime:

```bash
npm run studio:off   # Temporarily return to vanilla Antigravity
npm run studio:on    # Re-enable AGY Studio
```

To uninstall, run `bash ./uninstall.sh` on macOS or `.\uninstall.ps1` on Windows. Full instructions are in [INSTALL.md](./INSTALL.md).

**How it runs & platform status**: AGY Studio runs via a local background daemon, runtime injection scripts, and standalone plugins without modifying the official Antigravity installation, so official updates continue working normally. Daily-tested on macOS with Antigravity `2.39.0` (compatible with `2.33–2.39`); Windows passes automated CI but hasn't had long-term real-machine testing yet.

---

If AGY Studio makes Antigravity work better for you, consider giving it a Star — and feel free to open an Issue for bugs or ideas.
