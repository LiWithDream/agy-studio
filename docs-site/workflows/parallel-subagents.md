# Parallel Subagents & Independent Verification

The built-in `maga-fleet` plugin splits complex work across four specialized subagents so heavy search dumps, build logs, and retry loops stay out of your main conversation context.

---

## Four Specialized Subagents (`maga-fleet`)

`maga-fleet` runs four single-hop (`max_depth = 1`) subagents. Read-only `scout` uses `flash` for fast exploration, while `worker`, `runner`, and `verifier` inherit your active flagship model (`inherit`):

| Subagent | Default Model | Concurrency | Role & Boundaries |
| :--- | :--- | :--- | :--- |
| `scout` | `flash` | Up to 5 | Read-only codebase, log, web, and read-only SSH exploration; returns concise `<= 150`-word evidence receipts citing exact `file:line`. |
| `worker` | `inherit` | 3 soft (5 disjoint) | Bounded implementation edits inside a linked worktree on strictly disjoint `Owned files`; runs targeted unit tests only (never `git` writes or repo-wide builds). |
| `runner` | `inherit` | One loop per task | Runs iterative build, test, or environment fix loops (`<= 6` tries) and reports passing commands, diffs, and discovered environment facts. |
| `verifier` | `inherit` | 1–2 | Independent read-only auditor checking `git diff --name-only` against scope and verifying acceptance criteria against real-environment evidence. |

Active subagents appear live in the bottom-bar capsule and clear automatically once finished. Full role status and `50/50` split-pane inspection live in the auxiliary side panel so you can watch child progress without leaving your main thread.

---

## Clean Handoff & Context Guards

To prevent subagents from burning runaway context or returning bloated logs, deterministic guardrails govern child budgets and parent fan-out:

- **Two-Stage Child Context Gate**:
  1. **Soft wrap-up at `300k` tokens**: nudges the subagent to finish its current atomic step and return a structured receipt.
  2. **Hard handoff at `420k` tokens**: opens a 3-call grace window to leave files clean and compilable, then blocks further writes and requires a compact 5-field `HANDOFF_NEEDED` receipt (`<= 4,096` chars via `send_message`).
- **Parent & Receipt Hygiene**:
  - Enforces `max_depth = 1`, caps `send_message` receipts at `4,096` chars (write bulky logs to scratch and pass only path + summary), and blocks non-daemon subagent shell `sleep` loops above `120s`.
  - Prevents repeatedly waking an exhausted or `HANDOFF_NEEDED` child, guiding the parent to spawn a fresh child with the handoff brief instead.
  - Guards unrequested top-level Opus or ambiguous `"pro"` sessions and nudges parallel fan-out on broad multi-area edits (`>= 6` files across `>= 2` directories).

---

## Independent Verification & Failure Escalation

### Acceptance-Driven Verdicts (`PASS | PARTIAL | FAIL`)

`verifier` checks changes against user-observable acceptance criteria (ACs) and real runtime boundaries rather than relying on mocks alone:

- **`PASS`**: diff stays in scope, explicit ACs exist, and every required AC has fresh real-environment evidence (including live visual/layout checks for UI edits).
- **`PARTIAL`**: unit tests pass, but boundary, UI, live-runtime, or platform ACs lack fresh observation — or no AC contract was provided (`PARTIAL (no-contract)`).
- **`FAIL`**: out-of-scope edits, failing test/probe, or an observed defect.

Built-in verification commands for real-environment checks:

```bash
# Live CDP DOM/layout assertions, truncation checks & clipped screenshot capture
npm run probe:live

# Read-only real-corpus & cold-start shadow E2E check
npm run probe:shadow

# Zero-dependency parallel real-Chrome UI E2E suite (desktop, PWA & docs)
npm run test:ui:chrome -- --surface all

# Post-deploy live smoke & plugin pulse freshness check
npm run smoke:live -- --require-fresh-since-deploy
```

### Two-Step Failure Escalation (`/boost`)

When a session gets stuck repeating the same failing command (ignoring benign read-only checks like `ls` or `git status` in between), `maga-opus-gate` steps in cleanly:

1. **After `3` same-signature failures**: injects a one-shot nudge to delegate root-cause tracing to a fresh `scout` or `verifier`.
2. **After `2` more failures**: when the turn stops and Antigravity's native `/boost` command is available, surfaces a user-confirmed **`⚡ Try /boost`** state in `#agy-autonomy-pill` with an editable handoff brief combining your working memory and failure signature.
