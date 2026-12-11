# Autonomy Profiles, Auto-Compact & Cross-Model Review Gates

The single `#agy-autonomy-pill` beside the composer manages three unattended workflow safeguards under one quiet control (`Solo`, `Guarded`, or `Fleet`), holding non-urgent prompts until the agent finishes and waits at the composer.

| Preset | Review Gate (`opusGateMode`) | Auto-Compact (`autoCompactMode`) | Settle Verify (`fleetVerifyMode`) | Best For |
| :--- | :--- | :--- | :--- | :--- |
| `solo` | `off` | `semi` | `off` | Quick scripts, exploration, zero interruption |
| `guarded` *(default)* | `semi` | `semi` | `semi` | Daily engineering with non-blocking guardrails |
| `fleet` | `semi` (upgradeable) | `auto` | `auto` | Multi-repo parallel workflows & unattended runs (seeds `80%` / `300k` high-water caps) |

---

## Silent Resume on Dropped Runs

If Antigravity disconnects mid-stream or hits a transient tool stall, `resume-detector.mjs` reads local SQLite conversation state and flags `interrupted` runs (while explicitly ignoring clean completed bare `/compact` checkpoints) so one click or auto-resume continues safely without polluting your prompt with system boilerplate.

---

## Warm-Cache Auto-Compact, Token Cap & EOS Leak Guard

Antigravity prompt caches expire after short idle windows. `auto-compact-runner.mjs` monitors `Stop` hook snapshots and dispatches `/compact` in the background while the cache is still warm—**only when `classifyQuietBoundary()` confirms a quiet boundary**:

- **Allowed**: normal turn-end pauses above threshold, daemon background servers (`isDaemon: true`), and unconditional long timers/crons (`>= autoCompactMinWaitSec`, default `300s`, with a remaining-time guard blocking compaction if an imminent cron fires within `360s`).
- **Blocked (fail-closed)**: active foreground shell commands, running subagents/workflows, pending tool/plan/question approvals, short or conditioned timers (`TimerCondition`), or active child conversations.
- **Absolute Token Cap (`autoCompactHighWaterTokens`)**: For `512k` / `1M` context windows where a percentage threshold triggers too late, set an explicit token cap (`120k–800k`; automatically seeded to `300k` under the `fleet` preset when unset). When `highWater` is enabled, `maga-anchors` aligns its capture nudge at `85%` of your token cap so durable facts are recorded before compaction runs.
- **EOS Leak Guard (`autoCompactEosLeakGuard` & `quarantineEosLeaks`)**: Detects hallucinated turn-boundary role-crossover tails (fake `<SYSTEM_MESSAGE>` envelopes outside Markdown code spans/fences) strictly from model responses without touching raw chain-of-thought. Desktop and Remote PWA fold leaked tails behind a reversible quarantine bar (`quarantineEosLeaks`), while the sticky epoch-scoped contagion breaker (`autoCompactEosLeakGuard`) automatically triggers compaction to clear contaminated context before subsequent turns.

Unconfirmed compact requests verify checkpoint watermarks at claim time and automatically roll back after 60s without corrupting cooldown counters.

---

## Cross-Model Review Gates (`Opus High | Codex`)

`maga-opus-gate` provides read-only architectural, debugging, and pre-completion checkpoints across four semantic gates (`plan`, `risk`, `debug`, `stop`) under a clean **2-reviewer cross-family model**—configured under **Settings → Models & Agents**:

- **Two Dedicated Reviewers, Zero Auto-Substitution**:
  - **`Claude Opus 5.5 (High)` (`opus`, default)**: runs read-only checkpoints via `swarm` and keeps a `waiting` reviewer warm across multi-stage diff revisions (`0` idle tokens) before exiting cleanly with `--clear`.
  - **`OpenAI Codex CLI` (`codex`, optional via `maga-codex`)**: runs local `--sandbox read-only` cross-family audits with zero Claude/Gemini quota blocking.
  - **Strict Quota Floor Behavior**: When Claude Opus drops below configured 5-hour or weekly headroom thresholds, Studio pauses automatic triggers and surfaces a clear manual dock pill—**never auto-substituting another model**.
- **Codex Review & Analysis Capabilities (`maga-codex`)**:
  - Supports both adversarial **`code_review`** (`<= 5` high-impact findings) and **`analysis`** mode (`ALIGN | CHALLENGE | REVISE` verdicts with `verified_evidence`, `recommendations`, `open_risks`, and an authoritative CLI-observed `commands_run` ledger).
  - Supports optional read-only **`session_id` resume** bound fail-closed to canonical `cwd`, mode, and provider (bounded to `<= 2` resume rounds / `2M` cumulative input tokens, with automatic redacted sidecar report compaction above `3,500` chars).
  - **Dual-Slot OAuth / API-Key Configuration**: Configure your official ChatGPT/Codex OAuth channel and third-party API-key relay independently in Settings, guarded by `codexRelayAllowedRepos` and opt-in worktree-isolated `codex_exec` (`codexExecEnabled`).
  - **Official Codex 5h/7d Quota Pool**: When a direct Codex OAuth subscription is active, Studio adds a 3rd emerald (`#10A37F`) quota pool alongside **Gemini** and **Claude** across Desktop Quota Popover, Overview, and Remote PWA.
- **Plan-Mode Gate & Observed-Done Framing**: In `auto` mode, `exit_plan_mode` runs a read-only audit once per episode on complex plans and saves a plan snapshot; in `semi` mode, it surfaces a non-blocking review capsule. Both plan and stop review briefs anchor on `<= 3` user-observable acceptance criteria, assumption falsification, outside-diff omissions, and fresh live observation artifacts.
