# Managed Plugins Matrix

AGY Studio synchronizes managed user-space plugins idempotently into `~/.gemini/config/plugins/` (`%USERPROFILE%\.gemini\config\plugins\` on Windows). Hook commands are pinned automatically to your stable Node.js binary path (`stableNodePath()`) and never edit `~/.gemini/AGENTS.md`.

## Plugin Inventory (Auto-Generated from Source)

<!-- BEGIN GENERATED:PLUGINS -->
| Plugin | Install Tier | Lifecycle Hooks | Bundled Skills / Agents | Summary |
| :--- | :--- | :--- | :--- | :--- |
| `maga-opus-gate` | Default | `PreToolUse`, `PostToolUse`, `PreInvocation`, `Stop` | Skill `opus-gate` | Quota-guarded Claude Opus 5.5 & optional Codex architecture, debugging & audit checkpoints for Antigravity 2.0. |
| `maga-auto-compact` | Default | `Stop` | Skill `auto-compact` | Cache-aware automatic /compact before long schedule waits and on high context usage. |
| `maga-git-workflow` | Default | `SessionStart`, `PreToolUse` | Skill `git-workflow`, Skill `project-governance` | Zero-pollution tiered branch protection, parallel worktree management & per-conversation attribution across all Antigravity Git repositories. |
| `maga-anchors` | Default | `PreToolUse`, `PostToolUse`, `PreInvocation`, `Stop` | Skill `anchors` | Lineage Working Memory v4 (anchor_record MCP nomination, post-compaction re-anchor & compaction generation tracker) and zero-LLM .agents/locks.json PreToolUse guard. |
| `maga-fleet` | Default | None | Skill `maga-delegate`, Agent `runner`, Agent `scout`, Agent `verifier`, Agent `worker` | AGY Studio background parallel & clean-context subagent delegation (scout, runner, worker, verifier). |
| `maga-fast-io` | Optional (`--with-rules / -WithRules`) | None | None | Optional workspace execution, batch-read, and phase-gated progress rhythm rules. |
| `maga-codex` | Optional (`codexPluginEnabled`) | None | Skill `codex-exec`, Skill `codex-review` | Optional read-only cross-family backend code review via local OpenAI Codex CLI with relay repo allowlist and orphan-proof process cleanup. |
<!-- END GENERATED:PLUGINS -->

---

## Managing & Disabling Plugins

- **Default vs. Optional**: The 5 default plugins install automatically during `install` and `deploy`. Enable `maga-fast-io` with `--with-rules` / `-WithRules` and `maga-codex` with `codexPluginEnabled` in Settings.
- **Temporary pause**: Run `npm run studio:off` to pause UI attachment while keeping CLI/hook files intact, or toggle individual gates inside **AGY Studio Settings**.
- **Clean removal**: `node studio/cli.mjs rollback` strips injected bundles and removes Studio-managed plugins without deleting user conversations or personal settings.
