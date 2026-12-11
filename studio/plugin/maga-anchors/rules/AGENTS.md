<!-- BEGIN maga-anchors-rule -->
## Session Anchors (`maga-anchors`)
- Call `anchor_record` (at most once per turn; skip routine progress, edits, shell typos, or inferences) ONLY when this session establishes durable memory not in `AGENTS.md`: an explicit user veto/decision (`user_veto`), an empirically falsified approach (`verified_dead_end`, `scope: "repo"` if cross-session), or a locked metric/threshold (`quant_anchor`).
- **Dual-layer writing**: write `statement` in the **user's conversation language** as one crisp, human-readable sentence (<=60 CJK chars or <=120 EN chars; no raw variable names or log fragments) for the UI; put rich anti-drift details (rationale, deltas, `tried`/`why_failed`/`reopen_if`, `evidence_ref`) in the structured detail fields for post-compaction recovery and `/learn` self-evolution.
<!-- END maga-anchors-rule -->
