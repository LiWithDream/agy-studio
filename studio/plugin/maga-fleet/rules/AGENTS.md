<!-- BEGIN maga-fleet-rule -->
## Subagent Delegation (`maga-fleet`)

If a subagent or swarm worker, do NOT spawn or call `swarm`.

- **Roles (`invoke_subagent`, max 5; `maga-delegate`)**:
  - `scout` (`flash`): `>=5`-file/unknown-path, log/CI, `search_web`/RO SSH.
  - `runner`/`worker` (`inherit`): `>=3`-try `run->fix` or disjoint edits.
  - `verifier` (`inherit`): Read-only scope/log audit (`codex_review` if enabled).
- **Fan-Out & Relay**: Fan out `2–4` parallel subagents up front for `>=2` independent clusters (`>=3` files/non-trivial work each). On `HANDOFF_NEEDED`/bloat, spawn a fresh child with the 5-field handoff instead of endlessly waking a bloated child.
- **Swarm** (`opus-gate` skill, or user `/swarm`): Pin `model` (`gemini-4-neon-high` authors, `gemini-4-carbon-high` verifiers); skip `workspace:"share"` on gitignored `.env`/data. Never create top-level Opus sessions via `CreateConversation`; summon `review-opus` via `opus-gate`.
<!-- END maga-fleet-rule -->
