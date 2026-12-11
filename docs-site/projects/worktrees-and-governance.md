# Worktrees, Repository Guardrails & Governance

AGY Studio binds parallel sessions to isolated Git worktrees so multiple tasks can edit the same repository concurrently while keeping `main` clean.

---

## One Worktree per Session

Use the conversation topbar worktree menu (`#agy-wt-menu`) to inspect the current branch, switch between linked worktrees, create a new worktree inline, or trigger pre-merge verification and landing (see [Verify & Land](/workflows/verify-and-land)).

- **Inline creation & switching**: spin up a fresh feature/fix worktree from the top bar without leaving the thread; each conversation stays bound to its own working directory.
- **CLI helpers**: manage worktrees from the terminal with the global `maga-git-workflow/bin/wt.mjs` helper in any Git repo, or with `npm run wt:new -- <type>/<slug>`, `npm run wt:list`, and `npm run wt:clean -- <type>/<slug> --delete-branch` inside the AGY Studio repository.

![Per-session Git worktree switcher and creation](/images/demo-git-worktree-v2.webp)

---

## Per-Repository Protection Tiers

Configure per-repo protection rules under **Settings → Git Workflow**. Clear any repository override to inherit the global default. Policies are persisted under `~/.gemini/antigravity/anti-claude/`.

| Tier | Edit Routing | Typical Use |
| :--- | :--- | :--- |
| `observe` | Allows routine edits in the current checkout; irreversible-command and secret guards stay active. | Research repos, quick scratchpads, single-branch projects |
| `protect-main` | Blocks direct edits on protected branches (`main` / `master`) and routes changes to a feature branch or worktree. | Standard application repos with a protected integration branch |
| `worktree-only` | Requires linked worktrees for all code changes so the primary checkout remains untouched and clean. | Primary repos running live daemons or heavy parallel sessions |

Project gate settings also specify whether review gates inherit the global preset, how shell locks are enforced, and whether remote process cleanup uses shared-host or dedicated-host rules.

---

## Projects Hub & Workspace Hygiene

Open the **Projects** view to monitor active conversations, running background tasks, and linked worktrees across all repositories in one place:

- **Project Detail**: inspect repository diffs, edit project guidance, and launch **Distill** (`Learn`) to turn recurring fixes into durable project rules.
- **Per-repo hygiene**: review stale/merged conversations and squash-merged orphan worktrees per repository, and clean them up in batches with 24-hour reversible archive undo (see [Working Memory & Hygiene](/workflows/lineage-and-learn)).

![Projects Hub multi-repo overview](/images/projects-hub-v2.png)

---

## Repository Governance Files

Two optional JSON files under `.agents/` at the repository root let teams declare repo-specific rules checked locally by Studio's managed plugins:

- **`.agents/locks.json`** (`maga-anchors`): zero-LLM `PreToolUse` confirmation guard enforced locally before file edits or shell commands run. Supports:
  - `lockedFiles`: protected repo-relative paths (`path`, `quote`, `source`).
  - `paramLocks`: expected environment or command parameters (`key`, `expected`, `quote`).
  - `bannedPatterns`: regex rules scoped via `appliesTo` (`["shell"]` / `["file"]`) with optional `excludeFiles` and `reopenIf`.
- **`.agents/review-gate.json`** (`maga-opus-gate`): optional repo-local triggers extending the default high-risk review heuristics. Supports:
  - `highRiskPaths`: repo-relative paths or globs that escalate edits to review.
  - `deployCommands`: command token prefixes treated as deployment actions.
  - `longRunningPatterns`: regex patterns identifying long-running jobs.
  - `hazardBins`: executable basenames that require review before execution.
