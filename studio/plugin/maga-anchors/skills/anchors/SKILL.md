---
name: anchors
description: Inspect or author deterministic .agents/locks.json experiment/engineering locks and understand AGY Studio's Compaction Generation & Milestone Handoff workflow.
---

# AGY Studio Compaction Handoff & Deterministic Locks (`maga-anchors`)

Keep long-horizon research and engineering sessions immune to multi-compaction drift without polluting prompt context or autonomously mutating `AGENTS.md`.

## 1. Two Active Pillars
1. **Compaction Generation (`G`) & Milestone Handoff**: Tracks `step_type = 23` compactions (`G`). Because unrestated constraints decay with a half-life of ~2–3 compactions, consider handing off to a fresh milestone conversation via the unified Autonomy dock pill once `G >= 3`.
2. **Deterministic Locks (`.agents/locks.json`) & Action-Loop Escalation**: Zero-LLM `PreToolUse` `force_ask` guard protecting locked files, parameters, and falsified dead ends (`Tombstones`), plus deterministic `>= 3` consecutive failure-signature escalation to Review Gate `debug`. Note: `.agents/locks.json` is user-managed (`git-guard` gates structured file edits via `force_ask` diff approval usable from Desktop or Remote, while keeping shell writes hard-denied).

## 2. `.agents/locks.json` Schema
```json
{
  "schema": 1,
  "lockedFiles": [
    {
      "id": "auth-verify",
      "path": "src/auth/verify.ts",
      "quote": "Do not modify token verification logic without security review",
      "source": "turn#12"
    }
  ],
  "paramLocks": [
    {
      "id": "node-env",
      "key": "NODE_ENV",
      "expected": "production",
      "quote": "Keep release build strictly in production mode",
      "source": "turn#12"
    }
  ],
  "bannedPatterns": [
    {
      "id": "no-force-reset",
      "appliesTo": ["shell"],
      "pattern": "db:reset\\s+--force",
      "quote": "Destructive database reset is disabled in this workspace",
      "source": "turn#19",
      "reopenIf": "dedicated ephemeral staging DB"
    },
    {
      "id": "no-private-ip",
      "appliesTo": ["file"],
      "excludeFiles": ["ENV.md"],
      "pattern": "\\b10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b",
      "quote": "Do not write private network IPs into tracked files",
      "source": "turn#22"
    }
  ]
}
```

- Domain workflows (such as experiment harnesses using `tombstone_rules` / `locked_files` / `param_locks` / `exclude_files` aliases) share the exact same schema.
- `excludeFiles` matches both repo-relative paths and basenames (e.g. `"ENV.md"` exempts `ENV.md` at any depth; keep exempted files untracked).

## 3. Session Fact Nomination (`anchor_record` MCP Tool)
Nominate **one** high-signal session fact not already documented in `AGENTS.md` so it survives context compaction via post-compaction re-anchoring. Do **not** log routine progress steps, inferences, or facts already in `AGENTS.md`.

Supported `kind` values:
- `user_veto`: explicit user veto, constraint, or pivot (`statement`, `evidence_ref`).
- `verified_dead_end`: empirically falsified approach (`statement`, `evidence_ref`, `tried`, `why_failed`, optional `reopen_if`). Supports `scope: "session"` (default) or `scope: "repo"` for opt-in same-repo pitfall escort.
- `quant_anchor`: locked quantitative metric or configuration value (`statement`, `evidence_ref`, `metric_or_key`, `value`).

`anchor_record` records a nomination only; the local daemon verifies trajectory authority before durable commit and post-compaction re-anchoring.
