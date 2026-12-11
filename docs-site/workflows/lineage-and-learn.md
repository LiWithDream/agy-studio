# Lineage Working Memory v4, Workspace Hygiene & Rule Distillation

Long threads lose user vetoes, falsified dead-ends, and locked metrics across compactions, while finished worktrees and repeated command friction quietly pile up. AGY Studio pairs trajectory-verified working memory with repo-scoped workspace hygiene and zero-LLM rule distillation.

---

## Lineage Working Memory v4 (`maga-anchors`)

Rather than stuffing multi-kilobyte transcript summaries into every continuation window, **Lineage Working Memory v4** stores only trajectory-verified session anchors under `lineage-v4/` and restores them precisely when compaction happens:

- **Trajectory-Verified `anchor_record` MCP**: `maga-anchors` runs a standalone local stdio MCP server exposing `anchor_record` for three durable fact types not already covered by `AGENTS.md` / `GEMINI.md`:
  - `user_veto`: an explicit user veto or directional pivot.
  - `verified_dead_end`: an empirically falsified approach (with what was tried, observed error/metric, and optional reopen condition; supports `scope: "repo"`).
  - `quant_anchor`: a locked quantitative target, threshold, or metric anchor.
  Every write is verified fail-closed against the local primary chat SQLite database, deduplicated against active-worktree rule docs, and diffed against completed compaction checkpoints (`step_type = 23, status = 3`) so shell typos or unverified claims never pollute working memory. Adoption telemetry is deduplicated across three layers—the `anchor_record` MCP handler, the `PostToolUse` hook, and pulse adoption—so each verified record is counted once.
- **Bounded Post-Compaction Re-Anchoring**: After compaction completes, `maga-anchors` injects a bounded one-shot `PreInvocation` reminder (`<= 4` items, `<= 500` tokens) to restore critical anchors without touching the prompt cache on normal turns. High-water capture nudges fire at `>= 65%` context fill (or `85%` of `autoCompactHighWaterTokens`) so important facts are anchored before compaction.
- **Opt-In 72h Repo Pitfall Radar**: Verified `repo`-scoped dead-ends can be shared across sibling worktrees under the same `git-common-dir` for 72 hours (opt-in via `escort_repo_pitfalls`, with one-click per-item dismissal).
- **Hide-Empty Escort UI & Safe Handoff**: The composer-top Escort bar (`#agy-handoff-lineage-bar`) stays completely hidden (`0px`) on empty initial chats and opens only when verified anchors or handoff lineage exist—displaying honest workspace truth chips, resolve/dismiss controls, and bidirectional parent/child jump strips. Continuation windows inherit parent Model + Effort and linked worktree, enforce `DISCUSS_PENDING` write gating until your first confirmation, auto-archive the parent window, and guard retired parent schedules.

---

## Workspace Hygiene v2

Keep active repositories clutter-free without risking unmerged work or deleting chats permanently:

- **Repo-Scoped Overview Card (`Overview Workspace Hygiene`)**: Canonicalizes sibling worktrees by `git-common-dir` so each repository shows only its own actionable stale chats, orphan worktrees, and rule rot, plus compact read-only navigation links to other workspaces with pending items. Remote GitHub PR lookups stay off by default (opt in with `--include-prs`).
- **Safe Cleanup Gates & Squash-Merge Worktrees**: Merged-chat cleanup requires a 72-hour idle and commit-age gate and automatically excludes dirty worktrees, pinned/starred chats, running sessions, and active schedules. Orphan worktree scanning uses `git cherry` to detect squash-merged branches and removes clean orphan worktrees while preserving branches safely on the server side.
- **Real-Time Rule-Rot Cache & Stable Dismissals**: Structural rule-rot scans cache against `HEAD`, rule files, and `learn-state`, while per-item fingerprint dismissals (`chat:`, `wt:`, `rot:`) stay suppressed across refreshes.
- **24h Reversible Archive & CLI Undo**: Batch archive always uses reversible archiving (never permanent deletion) and retains a 24-hour undo receipt accessible from both the Overview card and the CLI (dry-run by default; add `--apply` to commit):
  ```bash
  node studio/cli.mjs maintain --dir .
  node studio/cli.mjs maintain --dir . --archive-merged --apply
  node studio/cli.mjs maintain --undo --apply
  ```

---

## Cross-Session Rule Distillation (`Learn Evidence Pack`)

Stop writing `AGENTS.md` or skills by guesswork. Studio harvests real cross-session friction strictly locally—**zero LLM calls and zero raw chain-of-thought reads**:

- **What it captures**: zero-edit same-family command **Pivot Pairs** (filtering normal TDD red-green edits and benign `grep`/`diff` exit `1`), `3×` consecutive failure loop recoveries, explicit mid-session correction-outcome pairs, and git-verified structural rule rot (`HEAD --diff-filter=D`), protected by dual self-echo suppression.
- **How to run it**: click **Distill** inside any **Project Detail** page or run:
  ```bash
  node studio/cli.mjs learn
  ```
- **What it produces**: a sanitized `<= 8,000`-character evidence bundle wrapped in `<untrusted_historical_evidence>` fences plus a 4-tier escalation prompt recommending whether each pattern belongs in a **Skill**, **Hook**, **Rule** (annotated `local-only` vs. `git-tracked` via `git check-ignore`), or **Script**.
