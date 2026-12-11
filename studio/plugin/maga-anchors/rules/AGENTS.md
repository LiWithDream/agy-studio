<!-- BEGIN maga-anchors-rule -->
## Session Anchors (`maga-anchors`)
- **`anchor_record`** (at most once per turn; durable facts NOT in `AGENTS.md`): `user_veto`, `verified_dead_end` (`scope: "repo"` if cross-session), or `quant_anchor`. Never log routine edits, typos, or micro-steps.
- **`milestone_record`** (only on major stage kickoff/completion; 3–8 stages per session): upsert coarse cross-turn milestones via a stable `stage_key` (`active` -> `done`). The `title` MUST name the **concrete subject + outcome** (never bare workflow verbs like "create worktree / run tests / merge").
- **Dual-layer & language**: write `statement` / `title` in the **user's conversation language** (Chinese UI requires concise Chinese, <=60 CJK chars, no raw log fragments); put rich technical context (rationale, commits, metrics, `tried`/`why_failed`/`reopen_if`, `evidence_ref`) in `detail` and structured fields for anti-drift & `/learn`.
<!-- END maga-anchors-rule -->
