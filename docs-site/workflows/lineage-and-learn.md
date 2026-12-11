# Persistent Working Memory, Rule Distillation & Workspace Hygiene

Long threads lose hard-won decisions across multiple compactions, recurring fixes get repeated from scratch, and finished worktrees quietly pile up. AGY Studio connects persistent working memory, cross-session rule distillation, and repo-level workspace hygiene into one local loop.

---

## Persistent Working Memory (`maga-anchors`)

Instead of stuffing bulky transcript summaries into every continuation window, `maga-anchors` stores verified high-signal facts under `lineage-v4/` and restores them precisely after compaction:

- **`anchor_record` MCP Tool**: runs a local stdio MCP server recording three durable fact types not already covered by `AGENTS.md` or `GEMINI.md`:
  - `user_veto`: an explicit user veto, constraint, or directional pivot.
  - `verified_dead_end`: an empirically falsified approach (what was tried, observed failure/metric, and optional reopen condition; supports `scope: "repo"`).
  - `quant_anchor`: a locked quantitative target, threshold, or benchmark metric.
  Every record is checked against the local conversation SQLite database and deduplicated against active-worktree rule docs so shell typos and unverified guesses stay out of working memory.
- **Bounded Post-Compaction Re-Anchoring**: after `/compact` completes, `maga-anchors` injects a compact one-shot reminder (`<= 4` items, `<= 500` tokens) to restore locked decisions without disturbing your prompt cache on normal turns. Capture nudges fire at `>= 65%` context fill (or `85%` of `autoCompactHighWaterTokens`) so important facts are saved before compaction runs.
- **Opt-In 72h Repo Pitfall Radar**: `repo`-scoped dead ends can be shared across sibling worktrees under the same repository for 72 hours (opt in via `escort_repo_pitfalls`, with one-click per-item dismissal).
- **Zero-Footprint Escort Bar & Safe Continuation**: the composer-top escort bar (`#agy-handoff-lineage-bar`) stays hidden (`0px`) on empty threads and appears only when verified anchors or continuation history exist, with resolve/dismiss buttons and parent/child jump links. Continuation windows inherit model, effort, and worktree, hold write tools until your first confirmation, and auto-archive the retired parent thread.

---

## Cross-Session Rule Distillation (`Learn`)

Turn recurring fixes and workflow conventions into project rules from actual local history — **100% local, zero LLM calls, and zero raw chain-of-thought reads**:

- **What it captures**: same-family command retry pivots (filtering out normal TDD red-green edits and benign `grep`/`diff` exit `1`), `3×` consecutive failure recoveries, mid-session user corrections, and git-verified stale rule references (`HEAD --diff-filter=D`).
- **How to run it**: click **Distill** inside any **Project Detail** page, or run:
  ```bash
  npm run learn
  ```
- **What it produces**: a sanitized evidence bundle (`<= 8,000` chars) with routing recommendations across four layers — **Skill**, **Hook**, **Rule** (annotated `local-only` vs. `git-tracked` via `git check-ignore`), or **Script**.

---

## Repo-Level Workspace Hygiene

Keep active repositories clean from the **Overview** page without risking unmerged work or deleting conversations permanently:

- **Repo-Scoped Overview Card**: groups sibling worktrees by repository (`git-common-dir`) so each repo surfaces only its own stale merged chats, orphan worktrees, and rule rot, alongside compact jump links to other repos with pending items. Remote GitHub PR lookups stay off by default (pass `--include-prs` to opt in).
- **Safety Gates & Squash-Merge Detection**: merged-chat cleanup requires a 72-hour idle and commit-age gate and excludes dirty worktrees, pinned/starred chats, active runs, and live schedules. Orphan worktree detection uses `git cherry` to catch squash-merged branches and cleans clean worktrees while keeping branch refs intact.
- **Real-Time Cache & Stable Dismissals**: rule-rot scans cache against `HEAD`, rule files, and `learn-state`; dismissed items (`chat:`, `wt:`, `rot:`) stay hidden across refreshes.
- **24-Hour Undo (UI & CLI)**: batch cleanup always uses reversible archiving (never permanent deletion) and retains a 24-hour undo receipt in both the Overview card and the CLI (dry-run by default; add `--apply` to execute):
  ```bash
  node studio/cli.mjs maintain --dir .
  node studio/cli.mjs maintain --dir . --archive-merged --apply
  node studio/cli.mjs maintain --undo --apply
  ```
