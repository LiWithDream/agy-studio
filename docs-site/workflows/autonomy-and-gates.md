# Autonomy, Compaction & Cross-Model Review

For large refactors and overnight runs, AGY Studio keeps long sessions steady, adds cross-model review at critical checkpoints, and bundles unattended workflow controls into one bottom-bar capsule.

---

## Auto-Resume & Cache-Aware Compaction

### Auto-Resume on Interrupted Runs

If Antigravity disconnects mid-stream or hits a request timeout, AGY Studio reads the local conversation state to detect incomplete turns (while ignoring cleanly finished `/compact` checkpoints) and lets you resume silently without injecting extra prompt boilerplate.

### Cache-Aware Compaction

Antigravity prompt caches expire quickly after idle pauses, forcing a full context re-read on the next turn. Auto-compact dispatches `/compact` in the background before the cache goes cold, gated by strict quiet-boundary checks:

- **Runs when safe**: normal turn-end pauses above your context threshold, long-running daemon processes (`isDaemon: true`), and unconditional long timers or cron waits (`>= autoCompactMinWaitSec`, default `300s`, automatically skipping if a scheduled cron is due within `360s`).
- **Skips when busy (fail-closed)**: active foreground shell commands, running subagents or workflows, pending tool/plan/question approvals, short or conditional timers, and child subagent threads.
- **Absolute Token Cap (`autoCompactHighWaterTokens`)**: For `512k` / `1M` context windows where a percentage threshold fires too late, set an explicit token cap (`120k–800k`; automatically set to `300k` under the `Fleet` preset when unset). When context reaches the cap mid-loop, a one-shot quiet-boundary nudge lets the turn settle cleanly so native `/compact` runs while the prompt cache is still hot.
- **Automatic watermark rollback**: If no new compaction checkpoint appears within 60 seconds, the request rolls back automatically without skewing cooldowns.

---

## Cross-Model Review (`Opus High | Codex | Route Automatically`)

`maga-opus-gate` adds background read-only architectural, engineering-plan, and pre-landing/completion reviews (`opusGateMode: off | on`, typically `0–1` automatic review per task on high-risk changes, with the legacy manual review proposal capsule removed), configured under **Settings → Models & Tools**:

- **Dedicated Reviewers, Explicit Models & Zero Silent Substitution**:
  - **`Claude Opus 5.5 (High)` (`opus`, default)**: runs read-only checkpoints via `swarm` with an explicit `model: "claude-opus-5-5-high"`, staying warm across diff revisions (`0` idle tokens while waiting) before exiting cleanly.
  - **`OpenAI Codex CLI` (`codex`, optional via `maga-codex`)**: runs local `--sandbox read-only` cross-family audits independently of your Claude and Gemini quotas.
  - **`Route automatically` (`split`)**: routes `plan` / `architect` / `brainstorm` / `ui-review` (and pure-UI `risk`) to `review-opus`, Codex-authored or dual-lane code diffs to `review-carbon` (`model: "gemini-4-carbon-high"`), and remaining non-UI code diffs to `codex_review`.
  - **Authentic Inbound Receipts**: `read_board` records authentic inbound reviewer verdicts; `analysis` / `ALIGN` never advances code baselines, and `--clear --verdict APPROVE` only consumes an observed inbound reviewer approval.
- **Codex Review, Analysis & Isolated Execution (`maga-codex`)**:
  - Supports both adversarial **`code_review`** (`<= 5` high-impact findings, Turn-1 completion-integrity checks flagging missing requested behavior / no-op stubs / `TODO` placeholders as `P1`, zero-trust framing with `<= 2`-anchor spot checks) and **`analysis`** mode (`ALIGN | CHALLENGE | REVISE` verdicts with verified evidence, recommendations, open risks, and a CLI-recorded `commands_run` ledger).
  - Supports optional read-only **`session_id` resume** bound fail-closed to canonical `cwd`, mode, and provider (capped at `<= 2` resume rounds, offloading reports above `3,500` chars to redacted sidecar files).
  - **Worktree-Isolated `codex_exec` & `checks[]` Guard**: opt-in `codexExecEnabled` enforces per-item `checks[]` (`PASS | FAIL | UNVERIFIED`), automatically downgrading `DONE` to `PARTIAL` if `checks` is empty or any item is non-`PASS`.
  - **Dual-Channel OAuth / API-Key Setup**: configure official ChatGPT/Codex OAuth and third-party API-key relays independently in Settings, guarded by `codexRelayAllowedRepos`.
  - **Codex 5h/7d Quota Pool**: when an official Codex OAuth subscription is connected, Studio adds a third emerald (`#10A37F`) quota pool alongside **Gemini** and **Claude** in the Quota Popover, Overview, and Remote PWA.
- **Engineering Plan & Architecture Review (`plan` / `architect`)**: extracts mandatory outcomes verbatim from the user request to catch silent scope shrinkage, checks key API/state/ownership invariants (`<= 2` anchor spot checks), and identifies the first realistic failure path plus smallest decisive check without applying product-ideation exemptions or demanding speculative hardening.

---

## Three Autonomy Presets (`Solo / Guarded / Fleet`)

Switch between presets anytime from the autonomy capsule beside the composer (`#agy-autonomy-pill`). Non-urgent prompts stay quiet until the agent settles and waits for input.

| Preset | Review Gate (`opusGateMode`) | Auto-Compact (`autoCompactMode`) | Settle Verify (`fleetVerifyMode`) | Best For |
| :--- | :--- | :--- | :--- | :--- |
| `Solo` | `off` | `semi` | `off` | Freeform exploration, writing, minimal interruption |
| `Guarded` *(default)* | `on` | `semi` | `semi` | Day-to-day engineering guardrails with automatic pre-landing review on high-risk changes |
| `Fleet` | `on` | `auto` | `auto` | Multi-repo parallel work & unattended runs (`80%` `Stop`-only compaction defaults) |

![Autonomy presets capsule switching between Solo, Guarded, and Fleet](/images/demo-autonomy-capsule-v2.webp)
