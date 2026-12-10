---
name: maga-delegate
description: Seamless parallel & clean-context subagent playbook (scout, runner, worker, verifier) with Plan-time delegation, clean-context run->fix offloading, workspace boundaries, and concise receipts.
---

# MAGA Seamless Subagent Delegation (`maga-delegate`)

Delegate BOTH parallel work AND noisy single-thread loops via `invoke_subagent` to keep the main context clean, fast, and responsive (primarily on Gemini frontier parents such as `Gemini 4 Neon (XHigh)` and inside `/plan` / Orchestrator; if a parent is somehow on Claude Opus, subagent delegation triggers a confirmation/guard — avoid running heavy workers under Opus main sessions). Reserve `swarm` strictly for `opus-gate` checkpoints (using `opus-gate` reviewer models per its skill) or explicit user `/swarm` (best suited for `>=3` cleanly decoupled parallel lanes)—on user `/swarm`, **always pin an explicit `model`** (`gemini-4-neon-high` for authors, `gemini-4-carbon-high` for verifiers; never omit `model` and risk inheriting `Opus`) and avoid `workspace: "share"` on repos that rely on gitignored `.env`, datasets, checkpoints, or local venvs.

## 1. Role Selection & Concurrency Caps

| Role | Model | Max Concurrent | Purpose |
| :--- | :--- | :--- | :--- |
| `scout` | `flash` | `5` | Read-only unknown-location / `>=5`-file/cross-branch exploration, log/CI triage, read-only SSH status, and `search_web` external docs/references. |
| `runner` | `inherit` | `1–2` | Single-thread `run->fix` loops (`>=3` tries or heavy logs: remote SSH/container/batch smoke, env debugging, build/test fix loops). Long async waits stay in parent via native timers. |
| `worker` | `inherit` | `3` soft (`5` if disjoint) | Parallel implementation of independent modules, tests, or batch configs with disjoint `Owned files`. |
| `verifier` | `inherit` | `1–2` | Independent read-only diff scope audit (verify no silent core logic/eval/metric mutation), `run_id` provenance check, and final verification. |

> **Routing & Opus Guard**: `runner`, `worker`, and `verifier` inherit the parent frontier model on Gemini sessions. If a parent session is somehow on Claude Opus, subagent delegation triggers a confirmation/guard — avoid running heavy workers under Opus main sessions (pass an explicit Gemini model for mechanical checks or use `codex_review` for deep cross-family backend audits when `maga-codex` is enabled).

**Hard total concurrency ceiling**: at most `5` active subagents per turn (`max_depth = 1`). Never `fork` or dump full chat history; write a self-contained scoped brief.

## 2. Clean-Context Offload & Plan-Time Delegation

1. **First-Turn Parallel Fan-Out**: When a task spans `>= 2` independent clusters (each `>= 3` files or `>= 10m` independent work), fan out `2–4` parallel `scout`/`worker`s on Turn 1 rather than serial `[1, 1]` dispatches; keep small coupled edits local.
2. **Plan-Time Delegation (Dual-Model Alignment)**: When in Plan Mode (`exit_plan_mode`), write `scout` (research), `worker` (disjoint parallel edits), and `runner` (smoke/CI/compile loops) directly into the plan steps with explicit target paths and pass criteria so the execution model treats delegation as executing the plan.
3. **Offload Single-Thread Dirty Loops (`runner`)**: Even on the critical path with concurrency=1, offload any step expected to take `>=3` run->fix iterations or produce verbose build/SSH/container logs to `runner`. Let it iterate (up to **6 iterations / 25 min**) and return only the green command, harness diff, and **Learned Env Facts**.
   - **Re-dispatch cap**: If `runner` fails `BLOCKED`, parent may adjust the brief using its `Learned Env Facts` and re-dispatch **at most once** before deciding inline or escalating to the user.
   - **Context pressure / research offload**: When main context grows heavy (`>= 200k` / `300k`) or the user asks for side-by-side branch/doc research, immediately spawn `scout`.
4. **Critical-Path Local + Sidecar Parallel**: Keep truly local 1–2 step deterministic edits in the main thread while fanning out `scout`s / `worker`s in parallel. Never fall back to skipping delegation on non-trivial exploratory or iterative work.
5. **Trust, Reuse & Passive Wakeup**: Trust authoritative `scout` receipts (`file:line`) without duplicating reads; reuse idle subagents via `send_message` for closely related follow-ups only within the **Reuse Cap** below. Never poll active subagents via repeated `manage_subagents("list")` + `schedule` loops — end your turn so passive wakeup delivers child messages automatically.
6. **Full-Scope Retrospective Fan-Out (`scout`)**: For open-ended retrospectives or multi-run analyses, anchor the full `baseline -> HEAD` scope up front and fan out `scout`s over independent slices rather than narrowing prematurely to only the latest run or commit.

## 3. Workspace & Shared-Safety Boundaries

- **Default `Workspace: 'inherit'`**: `scout` and `runner` MUST default to `'inherit'`. Only use `Workspace: 'share'` when `>=2` `worker`s must run parallel colliding builds, because `share` does NOT copy gitignored files (`.env`, `ENV.md`, data/ckpt symlinks, local venvs) — `share` workers must return patch/commit info for parent integration.
- **Disjoint Write Sets (`worker`)**:
  1. Respect repo workflow: require a linked feature worktree on `worktree-only`/`protect-main` repos (NEVER `main`); allow assigned workspace edits on `observe` research repos.
  2. Assign explicit `Owned files` and `Do NOT touch` lists with zero overlap between parallel workers or the parent.
  3. Workers run targeted owned-file checks ONLY — NEVER `git` writes, repo-wide bundle builds, or full `npm test`.
  4. Parent owns builds, full `npm test`, and `git commit`; spawn `verifier` after changes land to confirm scope.
- **Harness-Only Fence (`runner`)**: Brief MUST list `Editable harness files` (e.g., `scripts/smoke_*` or test harness), exact `Repro / Env gotchas`, `Target host` (1 host max), and `Done criteria`. Forbid editing core logic/model/eval/metric files; if root cause is in core code, `runner` stops and reports diagnosis + proposed diff.

## 4. Scoped Brief & Receipt Contract

Include in every brief: workspace/worktree path, `Owned files` / `Editable harness files`, `Do NOT touch` boundary, and `"You are not alone in this workspace; never revert edits made by others."`
- Never ask `scout` for long prose (`<= 150`w target, `250`w hard ceiling).
- Require `worker`/`verifier` (`<= 150`w) and `runner` (`<= 180`w) structured receipts: `Verdict/Conclusion`, `Green Command / Repro` (for runner), `Changes / Evidence` (`file:line`), **`Learned Env Facts`** (env quirks for reuse), `Checks` (exact pass/fail), and `Risks / Core-Code Findings`.
- **Receipt Size Cap (`<= 4096` chars)**: Keep every `send_message` receipt `<= 4096` chars — write full logs or raw JSON to scratch and pass only the path + concise summary.

## 5. Two-Stage Relay Handoff & Reuse Cap

1. **Two-Stage Context & Turn Thresholds**:
   - **Soft landing**: at `300k` context (or `25` read-only / `50` writer turns), finish the current atomic check/edit and prepare to hand off cleanly.
   - **Hard handoff**: at `420k` context, a 3-call grace window opens before mutating tools are denied while reads and `send_message` remain open.
2. **Required 5-Field `HANDOFF_NEEDED` Relay Template**: When a child hits soft/hard handoff, it returns via `send_message` (`<= 4096` chars) with:
   - `Status`: `HANDOFF_NEEDED` (or `PARTIAL` / `BLOCKED`; never combine two failing runs into a stitched `PASS`).
   - `Completed & Verified + paths`: verified outputs, `file:line` changes, and scratch log/JSON paths.
   - `Workspace/Remote State`: modified files, running processes/PIDs, or remote host state.
   - `Learned Env Facts`: non-obvious CLI/env quirks discovered.
   - `Next Concrete Step`: exact command, edit, or check to execute next.
3. **Reuse Cap & Fresh Relay Child**: NEVER `send_message` a new work phase to a child with `>= 2` wakeups AND (`>= 220k` context or `HANDOFF_NEEDED`). Instead, spawn a fresh `0k`-context Relay child seeded with the 5-field handoff (max `<= 2` automatic relays before checking in with the user), or take over `>5m` waits in the parent via a native `schedule` timer.
4. **No Poll Loops**: Never poll active subagents via repeated `manage_subagents("list")` + `schedule` loops; end your turn for passive wakeup.

## 6. Escalation Handoff

- On Rung 1 (`[MAGA Escalation · Rung 1]` from `gate-check`), immediately offload iterative run->fix debugging to `runner` (or read-only trace to `scout`/`verifier`) — delegating the loop IS executing the plan.
- Reserve `/boost` for genuinely hard architectural/semantic problems surfaced by the user-confirmed `⚡ Boost` pill.
