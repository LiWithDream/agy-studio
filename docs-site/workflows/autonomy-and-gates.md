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
- **Absolute Token Cap (`autoCompactHighWaterTokens`)**: For `512k` / `1M` context windows where a percentage threshold fires too late, set an explicit token cap (`120k–800k`; automatically set to `300k` under the `Fleet` preset when unset). When enabled, `maga-anchors` nudges you to save key decisions at `85%` of your cap so they carry past compaction.
- **Automatic watermark rollback**: If no new compaction checkpoint appears within 60 seconds, the request rolls back automatically without skewing cooldowns.

---

## Cross-Model Review (`Opus High | Codex`)

`maga-opus-gate` adds read-only architectural, debugging, and pre-completion reviews across four checkpoints (`plan`, `risk`, `debug`, `stop`), configured under **Settings → Models & Agents**:

- **Two Dedicated Reviewers, Zero Silent Substitution**:
  - **`Claude Opus 5.5 (High)` (`opus`, default)**: runs read-only checkpoints via `swarm` and stays warm across diff revisions (`0` idle tokens while waiting) before exiting cleanly.
  - **`OpenAI Codex CLI` (`codex`, optional via `maga-codex`)**: runs local `--sandbox read-only` cross-family audits independently of your Claude and Gemini quotas.
  - **Quota-Floor Pause**: when Claude drops below your configured 5-hour or weekly threshold, automatic triggers pause and surface a manual dock pill rather than silently switching models.
- **Codex Review, Analysis & Quota Sync (`maga-codex`)**:
  - Supports both adversarial **`code_review`** (`<= 5` high-impact findings) and **`analysis`** mode (`ALIGN | CHALLENGE | REVISE` verdicts with verified evidence, recommendations, open risks, and a CLI-recorded `commands_run` ledger).
  - Supports optional read-only **`session_id` resume** bound fail-closed to canonical `cwd`, mode, and provider (capped at `<= 2` resume rounds / `2M` cumulative input tokens, offloading reports above `3,500` chars to redacted sidecar files).
  - **Dual-Channel OAuth / API-Key Setup**: configure official ChatGPT/Codex OAuth and third-party API-key relays independently in Settings, guarded by `codexRelayAllowedRepos` and opt-in worktree-isolated `codex_exec` (`codexExecEnabled`).
  - **Codex 5h/7d Quota Pool**: when an official Codex OAuth subscription is connected, Studio adds a third emerald (`#10A37F`) quota pool alongside **Gemini** and **Claude** in the Quota Popover, Overview, and Remote PWA.
- **Plan-Mode Review**: in `auto` mode, `exit_plan_mode` runs one read-only audit per episode on complex plans and saves a plan snapshot; in `semi` mode, it shows a non-blocking review capsule. Reviews anchor on `<= 3` user-observable acceptance criteria, falsifying shaky assumptions, and spotting omissions outside the diff.

---

## Three Autonomy Presets (`Solo / Guarded / Fleet`)

Switch between presets anytime from the autonomy capsule beside the composer (`#agy-autonomy-pill`). Non-urgent prompts stay quiet until the agent settles and waits for input.

| Preset | Review Gate (`opusGateMode`) | Auto-Compact (`autoCompactMode`) | Settle Verify (`fleetVerifyMode`) | Best For |
| :--- | :--- | :--- | :--- | :--- |
| `Solo` | `off` | `semi` | `off` | Freeform exploration, writing, minimal interruption |
| `Guarded` *(default)* | `semi` | `semi` | `semi` | Day-to-day engineering guardrails that notify without blocking |
| `Fleet` | `semi` (upgradeable) | `auto` | `auto` | Multi-repo parallel work & unattended runs (`80%` / `300k` cap defaults) |

![Autonomy presets capsule switching between Solo, Guarded, and Fleet](/images/demo-autonomy-capsule-v2.webp)
