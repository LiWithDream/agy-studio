<!-- BEGIN maga-anchors-rule -->
## Session Anchors (`maga-anchors`)
- Call `anchor_record` (at most once per turn, skip trivial chat/progress) ONLY when this session establishes a durable fact not in `AGENTS.md`: an explicit user veto/pivot (`user_veto`), an empirically falsified approach (`verified_dead_end`, `scope: "repo"` if cross-session), or a locked metric/threshold (`quant_anchor`).
- Never record shell typos, routine edits, or inferences; keep `statement` concise and grounded in a concrete `evidence_ref`.
<!-- END maga-anchors-rule -->
