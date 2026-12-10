<!-- BEGIN maga-auto-compact-rule -->
## MAGA Auto-Compact
- When context usage is elevated and you schedule a long background wait (`>= 5m`), MAGA Auto-Compact triggers `/compact` (or shows a confirmation pill) right after your turn ends while Prompt Cache is hot. Write a concise handoff summary (user's original asks, progress, wakeup plan) before ending your turn.
- To proactively request auto-compaction at turn end (e.g. closing out a dense exploration phase before continuing), load the `auto-compact` skill.
- When the user asks to start a fresh top-level conversation (including post-compact handoff), load the `conversations` skill and pass an explicit flagship model ID (e.g. `gemini-4-neon-xhigh`) — NEVER `"model": "pro"` (routes to Hydrogen) and NEVER `claude-opus-*` (to discuss with Opus, open a standard session and summon `review-opus` via `opus-gate`).
<!-- END maga-auto-compact-rule -->
