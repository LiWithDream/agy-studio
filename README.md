<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/icons/hero-emblem-dark.png">
    <img src="./docs/images/icons/hero-emblem.png" width="44" align="absmiddle" alt="AGY Studio">
  </picture>
  &nbsp;AGY Studio
</h1>

<p align="center">Turn Antigravity into a controllable engineering workbench (macOS / Windows).</p>

<p align="center">
  <a href="#quick-start"><strong>Install Now ↓</strong></a> &nbsp;·&nbsp;
  <strong>English</strong> &nbsp;·&nbsp;
  <a href="./README.zh-CN.md">简体中文</a> &nbsp;·&nbsp;
  <a href="./INSTALL.md">Install Guide</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/en/v3-01-hero-compare-dark.webp">
    <img src="./docs/images/en/v3-01-hero-compare.webp" width="100%" alt="Vanilla Antigravity vs AGY Studio 3.0 live comparison: revealing the full workbench and Overview from left to right">
  </picture>
  <br>
  <sub>Same live workspace compared: AGY Studio 3.0 full workbench &amp; Overview on the left, vanilla Antigravity on the right</sub>
</p>

**Let your AI install it for you** — paste this prompt into Antigravity or any local coding agent:

```text
Read https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md and follow the steps to install or update AGY Studio for me.
```

<p align="center">
  <sub>Zero-invasive, never patches official binaries · <code>npm run studio:off</code> reverts cleanly anytime · macOS &amp; Windows 10/11</sub>
</p>

<br>

**AGY Studio** is a zero-invasive desktop workbench and engineering workflow suite for Antigravity. It fills in the missing layers from surface ergonomics to deep execution discipline — multi-project clarity, reading denoise, parallel worktrees, drift-resistant long runs, and verified landing. **v3.0** is the capstone release for this generation of the desktop suite, stable for daily use with compatibility maintenance going forward. The host-independent orchestration and cross-agent ideas distilled here continue in a separate project, **Apsis**.

| Layer | What It Solves | Core Capabilities |
| :--- | :--- | :--- |
| **[1. Daily Workbench](#1-daily-workbench)** | Buried status, noisy long threads, fragmented multi-machine projects | Unified footer, Overview &amp; status sidebar, layered reading denoise, cross-device Projects hub, Appearance Studio |
| **[2. Engineering Workflow](#2-engineering-workflow)** | Branch collisions, context drift on long runs, unverified merges | Worktree isolation &amp; tiered subagents, resume &amp; compiled memory, hard pre-merge checks &amp; independent review, 3-layer project rules |
| **[3. Beyond the Editor](#3-beyond-the-editor)** | Tasks that leave the IDE, run unattended, or span multiple machines | Guarded browser &amp; desktop automation, mobile remote control, self-hosted private-cloud Hub |

## 1. Daily Workbench

Start from the controls you glance at every minute — model picker, context, quotas, and live status — then scale up to reading denoise, multi-device project triage, and visual customization.

### 1. Status at a Glance: Unified Footer, Overview &amp; Status Sidebar

Keep model controls, context budgets, and task progress directly in view instead of hunting through nested menus.

- **Unified footer**: The model capsule combines the Orchestrator toggle, reasoning effort slider, and fluid motion feedback. You can set separate default models for project vs. standalone chats and lock the model at creation time to prevent drift. Context usage, 5-hour and weekly quotas, cache hit rate, generation speed (`tok/s`), and TTFT stay visible inline (plus local Codex CLI quotas when configured). Contextual action pills — resume prompt, compact/handoff hint, post-test review, or active review timer — appear only when needed and stay out of the way otherwise.
- **Right Overview panel**: A 4-tile quick bar (`⚓ Anchors | 📖 Memory | >_ Terminal | ↓ Export`) opens session boundaries, project docs, terminal, and Markdown export in one click. Below it sit workspace details, context breakdown, and real token totals that automatically roll up subagents and local CLI tools.
- **Status sidebar**: Five live running glyphs (primary orbit, subagent bot, background terminal, timer wait, background worker) and three pending-approval glyphs show every thread's state at a glance. Recent activity for the active terminal stays pinned at the top, and complex tasks expand in place as collapsible parent-child task trees.

<p align="center">
  <img src="./docs/images/en/v3-04-footer-overview.webp" width="100%" alt="Unified footer, right Overview 4-tile quick bar, and live status sidebar">
  <br>
  <sub>Right Overview 4-tile quick bar (Anchors / Memory), footer quota popover, and 5-state live sidebar glyphs</sub>
</p>

### 2. Signal Over Noise: Layered Conversation Folding

Once a multi-step task gets moving, tool logs and intermediate chatter bury the actual answer. AGY Studio keeps your eyes on what matters now:

- **Phase strips &amp; automatic folding**: Orchestrator planning and execution phases get distinct strips. The active phase stays in focus while completed earlier phases fold away automatically.
- **Inline plan preview**: Click any phase strip to inspect the full handoff plan in place. When Chinese UI and a Gemini API key are configured, it also generates a concise Chinese digest with one-click switching back to the raw plan.
- **Answer separated from evidence**: Trailing `### Evidence` / `### 凭据` sections collapse into a single expandable bar, paired with long code-block folding, a pinned step bar, and in-place edit-and-resend.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/en/v3-03-reading-denoise-dark.webp">
    <img src="./docs/images/en/v3-03-reading-denoise.webp" width="100%" alt="Layered conversation denoise: phase strips, inline plan drawer, and auto-folded evidence">
  </picture>
  <br>
  <sub>Dynamic phase focus, inline handoff plan drawer, and auto-folded evidence tail (Light &amp; Dark themes)</sub>
</p>

### 3. Multi-Project &amp; Cross-Device Triage: Projects Command Center

When you run several repositories across two or three machines, blocked approvals on another host should never slip through the cracks.

- **Per-terminal filter**: Switch the sidebar between local, remote, and cloud machines in one click. Pending approvals on another terminal surface an immediate alert dot.
- **Projects Command Center**: One screen aggregates "Needs decision" approvals and "New report" updates across every online device, per-machine project cards with token usage, remote branch updates and GitHub PR badges (`2 PR` / `↓ 1`), and a 14-day routine activity strip. Click any project to inspect or edit its rules and memory docs directly.

<p align="center">
  <img src="./docs/images/en/v3-02-projects-sidebar.png" width="100%" alt="Cross-device Projects Command Center and multi-state sidebar">
  <br>
  <sub>Cross-device decision &amp; report strip, local and remote project cards, PR badges, and 14-day routine activity dots</sub>
</p>

### 4. Make It Yours: Appearance Studio &amp; 7-Category Settings

True frosted-glass translucency, 10 built-in wallpapers (plus drag-and-drop or clipboard paste for your own images), 7 accent themes, corner-radius presets, full Simplified Chinese localization, and CJK font scaling. Everything lives in a flattened **7-category Settings panel** — side-by-side rail inside native Settings, slide-over drawer from the sidebar.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/en/v3-05-appearance-settings-dark.webp">
    <img src="./docs/images/en/v3-05-appearance-settings.webp" width="100%" alt="Appearance Studio and 7-category Settings drawer">
  </picture>
  <br>
  <sub>7-category Settings drawer and live Wallpaper Studio preview (matched Light &amp; Dark wallpapers)</sub>
</p>

## 2. Engineering Workflow

When work scales up to parallel feature branches, multi-hour refactors, or overnight experiments, babysitting chat threads does not scale. AGY Studio builds a closed loop around four real engineering failure modes — every core step works out of the box on native Antigravity capabilities:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/en/v3-workflow-pipeline-dark.png">
    <img src="./docs/images/en/v3-workflow-pipeline.png" width="100%" alt="AGY Studio 4-step engineering loop: Isolate -> Sustain -> Verify -> Compound">
  </picture>
  <br>
  <sub>Every finished delivery leaves behind reusable engineering discipline and boundary memory for the next cycle</sub>
</p>

### 1. Parallel Without Collisions: Worktree Isolation &amp; Tiered Subagents

**The problem**: Running several tasks in the same repo should never cause file collisions, and research dumps or test logs should never crowd out your main thread.

- **One Git worktree per session**: Each session gets its own sibling worktree automatically so parallel branches stay isolated and `main` stays clean. Per-repo protection supports three tiers (observe / protect `main` / worktree-only), backed by destructive-command guards and `.agents/locks.json` deterministic file locks.
- **Three background subagent roles (`maga-fleet`)**: `scout` for read-only deep investigation and evidence gathering, `worker` for disjoint file-slice implementation, and `runner` for iterative build, test, and environment loops that keep noisy logs out of the main thread.
- **Parent-child task trees**: Long-lived sub-tracks split into collapsible sub-conversations and roll their progress back into the parent composer in one click.
- **Optional · Local Codex execution slot (`maga-codex`)**: With local OpenAI Codex CLI configured (official OAuth, API key, or relay), delegate bounded worktree coding via `codex_exec` / `codex_resume` with cross-process write locks and `owned_files` boundary auditing.

<p align="center">
  <img src="./docs/images/en/v3-06-parallel-worktree.webp" width="100%" alt="Top-bar Worktree switcher and Project Room remote sync">
  <br>
  <sub>Top-bar Worktree switcher and Project Room (workspace, Remote &amp; PRs, project usage, rules &amp; memory)</sub>
</p>

### 2. Long Runs Without Drift: Resume &amp; Compiled Memory

**The problem**: Long runs break when streams stall mid-flight or when repeated compactions wipe out earlier constraints and ruled-out dead ends.

- **When interrupted**: If a run drops unexpectedly, the footer surfaces an on-demand `▶ Resume` pill to pick up right where it stopped.
- **Near the context threshold**: Auto-compact triggers `/compact` only at natural turn boundaries (before long waits or after a clean reply), never mid-execution.
- **After compaction**: `maga-anchors` injects a compact 3-section compiled session state carrying paired allow/deny boundaries, verified dead ends, and locked metrics (zero extra tokens on normal turns). After multiple compactions it offers lossless cross-chat handoff, backed by local SQLite full-text search across past decisions.

### 3. Verified Before Landing: Hard Merge Checks &amp; Independent Review

**The problem**: A model saying "tests passed" is not enough to merge into `main`. Meaningful changes deserve real local evidence and a second pair of eyes.

- **Three hard pre-merge checks**: Before unlocking the merge button, the top bar verifies real exit codes straight from local command logs, scans the diff for deleted tests or added `skip` markers, and checks sibling active worktrees for overlapping modified files. Copy a structured PR summary or prune merged orphan worktrees in one click.
- **Multi-checkpoint independent review**: Trigger background read-only reviews at plan, risky-diff, or completion checkpoints using in-host `Opus High`, local `Codex`, or automatic routing. With local Codex CLI connected, a green test run unlocks one-click background `codex_review` with zero main-chat context pollution (`P0/P1/P2` findings with one-click send-fixes).

<p align="center">
  <img src="./docs/images/en/v3-07-review-verify-land.webp" width="100%" alt="Cross-model review popover and pre-merge Worktree verification">
  <br>
  <sub>Background cross-model review entry and top-bar Worktree pre-merge verification menu</sub>
</p>

### 4. Lessons That Stick: 3-Layer Project Rules &amp; On-Demand Skills

**The problem**: Hard-won lessons should neither vanish into chat history nor bloat the system prompt on every single turn.

- **Three plain-Markdown layers**: `AGENTS.md` (project charter) → `.agents/rules/` (path-scoped on-demand rules) → `.agents/memory/` (long-term notes), shared live across sibling worktrees.
- **One-click promotion &amp; delete protection**: Promote any session anchor into a project or global rule from the Overview drawer. Clauses tagged with `Why-Pin` resist accidental deletion, and global rule edits require explicit confirmation.
- **Progressive-disclosure architecture**: All 9 self-contained managed plugins pair minimal always-on rules with on-demand skills, enforcing engineering guardrails while keeping baseline context lean.

<details>
<summary><strong>View all 9 self-contained managed plugins</strong></summary>

| Plugin | Responsibility |
| :--- | :--- |
| `maga-fast-io` | Always-on execution discipline, concise decision briefs, and `### Evidence` formatting |
| `maga-git-workflow` | Tiered branch protection, parallel Git worktree lifecycle, and destructive-command guards |
| `maga-fleet` | Background 3-role subagent fan-out (`scout` / `worker` / `runner`) and sub-conversation trees |
| `maga-anchors` | Atomic boundary anchors, workspace SQLite history search, compiled compaction recovery, and `Why-Pin` / file locks |
| `maga-auto-compact` | Warm-cache automatic compaction triggered strictly at natural turn boundaries |
| `maga-opus-gate` | Cross-model review routing and merge-gate receipt verification |
| `maga-codex` | Optional: local Codex CLI isolated coding (`codex_exec`) and background read-only review (`codex_review`) |
| `maga-browser` | Optional: dual-mode guarded browser engine (managed headless slots + personal Chrome `AGY` Tab Group) |
| `maga-computer-use` | Optional: window-scoped guarded desktop GUI automation |

</details>

## 3. Beyond the Editor

When tasks step outside the IDE, run while you are away from your desk, or span multiple machines, AGY Studio adds three optional extensions:

### 1. Guarded Browser &amp; Desktop Automation

A unified local Automation Broker lets agents drive web pages (`maga-browser`: lightweight managed headless slots plus silent personal Chrome `AGY` Tab Group takeover when login state is needed) and native desktop windows (`maga-computer-use`) under explicit guardrails:

| Risk Tier | Typical Actions | Policy |
| :--- | :--- | :--- |
| **Green · Read-only** | Page reads, DOM observation, window inspection | Auto-allowed with zero interruptions |
| **Amber · Interactive** | Form submission, outbound messages, publish/delete | Scoped approval from desktop or phone |
| **Red · High-sensitivity** | Password fields, CAPTCHA/2FA, payment pages, OS security prompts | Hard-blocked with one-tap global stop on desktop &amp; mobile |

### 2. Mobile Remote Control

Step away from your desk without pausing long runs. Both the **Web PWA** and the lightweight **Android client** (with background keep-alive and push notifications) let you approve commands, send follow-ups, upload files, read code diffs and natively rendered MathML formulas, and halt automation remotely. Pair with Tailscale or Cloudflare Access for secure off-network access.

<p align="center">
  <img src="./docs/images/en/v3-08-remote-mobile.png" width="100%" alt="Mobile Remote Control: live approvals, native MathML formulas, and code diffs">
  <br>
  <sub>Web PWA / Android remote control: live tool approvals, native MathML formulas, and code diffs</sub>
</p>

### 3. Cross-Device Private-Cloud Hub

```text
Device A (Office Mac) ⇄  Zero-Dependency Self-Hosted Hub (npm run hub)  ⇄  Device B (Home Windows)
```

Connect multiple machines over Tailscale or a private LAN to sync redacted session history, hand off session anchors with optimistic locking, share a cross-platform verification ledger, and serve optional Docker-free read-only code-graph queries.

## Quick Start

**Requirements**: macOS or Windows 10/11 (Linux is not supported), Node.js 22+, and Antigravity.

**One-line CLI install**:

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

**Everyday commands** (see [INSTALL.md](./INSTALL.md) for checksums, troubleshooting, and offline bundles):

| Action | Command |
| :--- | :--- |
| Enable Simplified Chinese UI (off by default, also toggleable in Settings) | `node studio/cli.mjs config set i18n true` |
| Run health &amp; daemon diagnostics | `node studio/cli.mjs doctor` |
| Temporarily revert to vanilla Antigravity | `npm run studio:off` |
| Re-enable AGY Studio | `npm run studio:on` |

<details>
<summary><strong>Reversible uninstall anytime</strong></summary>

- **macOS**: `bash ~/.local/share/agy-studio/uninstall.sh` (add `--purge` to also remove personal config &amp; cache)
- **Windows PowerShell**: `powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\agy-studio\uninstall.ps1"` (add `-Purge` to also remove personal config &amp; cache)

</details>

> [!NOTE]
> **Zero-invasive architecture &amp; host baseline**: AGY Studio runs through a local background daemon, runtime injection scripts, and self-contained managed plugins. It **never modifies Antigravity binaries or core host config**, so official updates continue normally. Verified against Antigravity `2.41.1` (compatible with `2.33–2.41`) on macOS and Windows 10/11.

---

## Closing Note for v3.0

AGY Studio grew out of real daily friction — starting as a handful of small UI fixes and evolving into a full engineering suite covering desktop ergonomics, parallel worktrees, drift-resistant memory, independent review, automation, and mobile remote control. At **v3.0**, everything it set out to do for Antigravity is complete, making this a clean capstone release.

Building it all the way through also made one thing clear: engineering orchestration, outcome-driven verification, and multi-model collaboration should not be tied to a single closed-source host. Those core ideas now live on in a separate, host-independent project called **Apsis**.

Thank you to everyone who used it, filed bugs, and pushed the design forward. If AGY Studio made your engineering days a little smoother, leave a Star — see you on the next chapter.

<p align="center">
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/icons/hero-emblem-dark.png">
    <img src="./docs/images/icons/hero-emblem.png" width="32" alt="AGY Studio">
  </picture>
</p>
