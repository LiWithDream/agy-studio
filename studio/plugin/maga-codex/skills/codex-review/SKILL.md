---
name: codex-review
description: Optional read-only cross-family backend code review via local OpenAI Codex CLI (`codex_review`) with relay repo allowlist and orphan-proof cleanup.
---

# MAGA Codex Review (`codex-review`)

Run an independent, read-only cross-family backend code review via the `maga-codex` MCP tools (`codex_status`, `codex_review`, `codex_cancel`).

## When to Use (Strictly Opt-In)
- Only invoke `codex_review` when the user explicitly asks for a Codex / OpenAI review, or when Codex is selected as the Review Gate reviewer.
- **Best-fit scope**: backend logic, concurrency, state machines, security boundaries, and narrow code/math fact-checks.
- **Avoid**: using Codex for open-ended strategy/ideation, or demanding production-level defensive hardening on exploratory, prototype, or one-off experiment scripts.
- **NEVER** substitute `codex_review` for routine `maga-fleet` delegation (`scout`, `runner`, `worker`, `verifier`).

## Author != Reviewer, Signal Filter & Plain-Language Translation
- Treat Codex findings as an external peer review, never as ground truth.
- **Parent Signal Filter & Plain-Language Translation**: never paste raw Codex jargon verbatim to the user; filter out speculative or pedantic P2s, verify cited `file:line` sources and run relevant local tests first, and present plain-language practical impact.
- Codex runs under `--sandbox read-only` (`--ephemeral` by default) and cannot edit workspace files.
- **Residual read risk**: `--sandbox read-only` blocks writes only (it can still read files outside `cwd` at the OS level), so the relay repo allowlist and cwd-contained `files` scoping remain essential.

## Workflow
1. **Preflight (`codex_status`)**:
   - Call `codex_status` with `{ cwd }` to check `codex` CLI availability, auth configuration (`configured`), active provider transport (`isThirdPartyRelay`), and `repo_access`.
   - If `isThirdPartyRelay` is `true` and `repo_access.allowed` is `false` (`relay_repo_not_allowlisted`), stop and surface the exact denied repo path and active relay to the user: add that repo path to `codexRelayAllowedRepos` in AGY Studio Settings (or `AGY_CODEX_ALLOWED_REPOS`), or switch `~/.codex/config.toml` to an official OpenAI direct endpoint.
   - **Never** expect unlisted repos or unrelated local paths to be auto-allowed on third-party relays.
2. **Dispatch (`codex_review`)**:
   - Provide `cwd` (exact worktree/repo root), focused `prompt` (diff scope, invariants, suspected risks — never secrets), optional `files` list, optional `mode`, and optional `model` / `reasoning_effort` (`low` | `medium` | `high` | `xhigh`) / `timeout_sec`.
   - **Modes**:
     - `mode: "code_review"` (default): pragmatic backend code audit returning `verdict` (`APPROVE` | `REVISE` | `HOLD`), plain-language `summary`, up to 5 concrete `findings` (`P0`–`P2` with `line_range`, `failure_scenario`, `minimal_fix`), observed+reported `commands_run`, `git_stat`, `usage`, and `estimated_cost_usd`.
     - `mode: "analysis"`: materiality-first architecture, design, or experiment fact-check returning `verdict` (`ALIGN` | `CHALLENGE` | `REVISE`), plain-language `summary`, `verified_evidence` (`[{ claim, source, finding }]`), `recommendations`, up to 3 material `open_risks`, observed+reported `commands_run`, `git_stat`, `usage`, and `estimated_cost_usd`.
   - **Optional Read-Only Session Continuity & Resume Budget**:
     - New calls pass `--ephemeral` by default (`ephemeral: true`). When planning a bounded follow-up audit or analysis, pass `ephemeral: false` on Turn 1 to receive a server-bound `session_id`.
     - On Turn 2+, pass that `session_id` with the matching `cwd`, `mode`, and provider to continue strictly under `--sandbox read-only`. Resuming fails closed on unknown IDs, cross-mode (`exec` / `code_review` / `analysis`), cross-cwd, or cross-provider mismatches.
     - **Resume Budget**: `codex_review` enforces a max of **2 resume rounds** or **2M cumulative input tokens** per `session_id` (returning `codex_resume_budget_exceeded`); for multi-round fix regressions, start a fresh `ephemeral: true` review with a concise git diff scope instead.
   - **Output Compaction & Error Signals**:
     - Oversized results (`> 3500` chars) return a shape-preserving trimmed inline summary with `truncated: true` and a redacted full JSON sidecar at `report_path`; read `report_path` only when you need untruncated finding details.
     - Rate-limit / usage-limit CLI failures return `error: "codex_quota_exhausted"` (with optional `retry_hint`).
   - Returned `commands_run` is authoritative from redacted CLI-observed executions (separating any unobserved model self-reports into `commands_reported_unobserved`, and falling back to redacted self-reports only when no CLI commands were observed).
3. **Abort (`codex_cancel`)**:
   - Call `codex_cancel` (`{ job_id }` or `{ job_id: "all" }`) if a review becomes obsolete or hangs; process groups are terminated cleanly.
