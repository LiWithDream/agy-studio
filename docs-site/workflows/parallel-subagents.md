# Parallel Subagents, Verifier Protocol & `/boost` Escalation

The default `maga-fleet` plugin provides clean-context subagents for research, implementation, run-and-fix loops, and independent acceptance verification—backed by deterministic parent/child context guards and Observed-Done live probes.

---

## Background Parallel Subagents (`maga-fleet`)

`maga-fleet` is a default zero-hook managed plugin that bundles four `max_depth = 1` custom subagents tuned for clean parent context and parallel safety. Only read-only `scout` uses `flash`; `runner`, `worker`, and `verifier` inherit your active flagship model (`inherit`):

| Subagent | Default Model | Concurrency | Role & Boundaries |
| :--- | :--- | :--- | :--- |
| `scout` | `flash` | Up to 5 | Read-only codebase, log, `search_web`, and read-only SSH explorer; returns concise `<= 150`-word evidence receipts (`250`w hard cap) citing exact `file:line`. |
| `runner` | `inherit` | One loop per task | Owns iterative build, test, or environment troubleshooting within a harness-only edit fence (`<= 6` iterations) and reports passing commands, diffs, and learned env facts. |
| `worker` | `inherit` | 3 soft (5 disjoint) | Bounded implementation edits inside a linked feature worktree on strictly disjoint `Owned files`; runs targeted unit tests only (never full `npm test` or `git` commits). |
| `verifier` | `inherit` | 1–2 | Read-only independent auditor checking `git diff --name-only` against owned scope and auditing Acceptance Criteria against real-environment observations. |

Active subagents show in a fixed-width main-footer capsule that retires completed children immediately without waiting for manual dismissal; full role details and `50/50` split panes live in the side-panel composer.

---

## Two-Stage `300k` / `420k` Relay Handoff & Parent Guards

To prevent runaway subagent token burn and bloated receipts, `maga-opus-gate` enforces deterministic parent and child guardrails whenever `maga-fleet` is installed:

- **Two-Stage Child Context Gate**:
  1. **Soft landing at `300k` tokens**: nudges the child to wrap up cleanly and return a structured receipt.
  2. **Hard handoff gate at `420k` tokens**: opens a 3-call mutating grace window to leave files clean and compilable, after which mutating tools block and require a 5-field `HANDOFF_NEEDED` relay receipt (`<= 4,096` chars via `send_message`). Non-polling turns freeze the episode clock, while non-daemon subagent shell `sleep`/poll loops above `120s` are blocked.
- **Parent & Depth Guards**:
  - Enforces child `max_depth = 1` and a `<= 4,096`-char `send_message` receipt limit (write bulky logs/JSON to scratch and pass only the path + summary).
  - Caps parent `send_message` reuse on exhausted or `HANDOFF_NEEDED` children, directing the parent to spawn a fresh relay child instead.
  - Blocks unrequested top-level Opus or ambiguous `"pro"` `CreateConversation` HTTP calls, guards Opus-parent `invoke_subagent` calls, and nudges passive wakeup over polling loops or fan-out on broad multi-file edits (`>= 6` files across `>= 2` areas).

---

## AC-Driven Verifier Protocol (`PASS | PARTIAL | FAIL`) & Observed-Done Probes

`verifier` evaluates changes directly against user Acceptance Criteria (ACs) and real runtime boundaries rather than author-written mocks alone:

- **`PASS`**: Diff scope is clean, an explicit AC list exists, and every required AC has fresh, unmocked real-environment evidence (including live visual/geometry verification for layout or UI edits).
- **`PARTIAL`**: Unit tests pass, but one or more boundary, UI/visual, live-runtime, or platform ACs lack fresh real-environment observation—or no AC contract/probe was provided (capped at `PARTIAL (no-contract)`).
- **`FAIL`**: Scope violation, failing test/probe, or observed defect.

AGY Studio bundles dedicated Observed-Done verification commands for real-environment checks:

```bash
# Live CDP DOM/geometry assertions, truncation checks & clipped PNG screenshot capture
npm run probe:live

# Strictly read-only real-corpus & cold-start shadow E2E audit
# (handoff-lineage.json, lineage-v4/, maga-anchors adoption, maintenance-snapshot.json)
npm run probe:shadow

# Single-shot organic trigger-surface & prompt-hygiene probe (dry-run by default; --live reversible)
npm run probe:organic

# Zero-dependency 84-scenario parallel real-Chrome UI E2E suite across all 3 surfaces
npm run test:ui:chrome -- --surface all

# Post-deploy live smoke + plugin pulse freshness & peer-skew verification
npm run smoke:live -- --require-fresh-since-deploy
```

### Parallel Real-Chrome UI E2E Suite (`test:ui:chrome`)

For full visual and interaction verification before landing UI work, `npm run test:ui:chrome -- --surface all` launches an isolated, zero-dependency headless Google Chrome CDP worker pool running **84 parallel scenarios across all three surfaces**:

- **Desktop Injected UI (`40` scenarios)**: macOS and Windows Lite (`data-agy-perf="lite"`), light/dark themes, True Glass Appearance Studio, narrow-split layouts, Settings views, Quota Popover, Anchors, Autonomy, and Verify & Land.
- **Remote Control PWA (`32` scenarios)**: real WebCrypto pairing and WebSocket mock gateway across mobile-to-desktop viewports, file upload/download and Range media, modal focus traps, and `>= 32px` mobile touch targets.
- **VitePress Docs Site (`12` scenarios)**: English and Simplified Chinese pages, local search, code highlighting, and internal anchor integrity.

Every scenario automatically enforces DOM/layout, horizontal overflow, severe truncation, z-index occlusion, WCAG 2.1 AA contrast, accessibility, Win32 zero-blur Lite mode, and True Glass single-layer translucency audits (filter with `--surface desktop|pwa|docs`).

---

## Two-Step Failure Escalation & `/boost`

To break infinite debug loops without burning high-tier tokens prematurely, `maga-opus-gate` pairs `transcript.jsonl` command exit-code tracking with a two-rung ladder (`escalation.mjs`):

1. **Rung 1 (`3×` same-signature command failure)**: injects a one-shot `PreInvocation` hint nudging the agent to delegate clean-context failure tracing to `scout` or `verifier` (ignoring benign read-only `ls`/`git status` calls in between).
2. **Rung 2 (`+2` additional failures after Rung 1)**: on turn stop, surfaces a user-confirmed **`⚡ Try /boost`** capsule state in `#agy-autonomy-pill` when Antigravity's native `/boost` command is available, pre-building an editable handoff brief combining your session working memory and failure signature.
