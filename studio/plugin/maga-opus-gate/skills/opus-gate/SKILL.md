---
name: opus-gate
description: Quota-guarded review workflow using Claude Opus 5.5 (High) via swarm or optional Codex CLI (codex_review) for plan review, high-risk diffs, repeated debugging failures, and pre-completion audits.
---

# MAGA Review Gate (`opus-gate`)

Run a lean, high-signal checkpoint review using the clean 2-reviewer model: **`Claude Opus 5.5 (High)`** (`claude-opus-5-5-high`, worker `review-opus` via `swarm`; never `medium`) as architectural/plan/global reviewer, or optional **`Codex`** (`codex_review` MCP tool from `maga-codex`) when selected (`opusGateModel: 'codex'`) or explicitly requested for backend audits.

## Procedure

### Fast-Path: Explicit User Request
- If the user explicitly asks for a review or checkpoint, **skip Step 0 Preflight AND skip `swarm{action: "models"}` quota threshold gating**.
- **Never Spawn Top-Level Opus Sessions**: When the user asks to brainstorm or discuss with Opus, NEVER create a new top-level `claude-opus-*` conversation via `CreateConversation` — open a standard Gemini session and summon `review-opus` via `swarm`.
- Launch `claude-opus-5-5-high` (worker `review-opus`) for Opus reviews (or when configured `opusGateModel` is `'opus'`). If the runtime returns an actual quota exhaustion or model error, notify the user directly — **never auto-substitute Opus with Carbon or Codex**.
- **Codex CLI Reviewer (`opusGateModel === 'codex'`)**: When `opusGateModel === 'codex'`, Step 0 returns `reviewerModel: "codex"` / `dispatchTool: "codex_review"`, or the user explicitly asks for a Codex review, invoke the read-only `codex_review` MCP tool from `maga-codex` directly instead of `swarm`. If `codex_review` fails (binary missing, relay repo not allowlisted, timeout, or schema error), treat the gate as **not passed** (fail-closed — never silently approve; rerun or invoke `review-opus` manually).
- **Optional Dual-Expert Protocol (Explicitly Requested Only)**: Only when the user explicitly requests **both** Claude Opus and Codex (never auto-triggered or substituted):
  - **Cross-Family Split & Triage**: Codex (`codex_review`) excels at backend logic, concurrency, state machines, security boundaries, and narrow code/math fact-checks; reserve open-ended direction, trade-offs, and architecture co-design for `review-opus`. Filter overly defensive or pedantic Codex P2s and summarize in plain language.
  - Require `review-opus` to verify material code, CLI, or config feasibility claims directly against repository files within its existing `<= 3` tool-call read budget before issuing a final ruling.
  - When Codex surfaces verified `file:line` findings or counter-evidence (using `codex_review` with `mode: "analysis"` for plans/architecture or default `code_review` for diffs), feed only the concise verified `file:line` evidence delta to the warm `review-opus` worker via `post_message` in Round 2 so prompt cache stays intact.

0. **Step 0: Preflight Gate (Required for Model-Initiated Semantic Checkpoints)**:
   - Run this preflight check **before** calling `swarm` whenever you initiate a Review Gate via semantic self-judgment. (Skip Step 0 on explicit user requests OR `[MAGA Review Gate]` / `[MAGA Opus Gate]` `PreToolUse` plan-gate / `Stop` auto-continue hooks.)
   - Always pass `--model` with your active session model name/id so self-skip works accurately:
     ```bash
     node ~/.gemini/config/plugins/maga-opus-gate/hooks/gate-check.mjs --preflight --kind <plan|risk|debug|stop> --model "<your current model name or id>" --reason "<concise 1-line summary>" --cid "<Conversation ID>" [--files "<comma-separated paths>"]
     ```
     (Omit `--cid` only if no conversation ID is available in your context.)
   - Branch strictly on the returned JSON `action`:
     - `"skip"` → Do **NOT** call `swarm`; proceed silently.
     - `"propose"` → Do **NOT** call `swarm`; add a concise 1-line note at the end of your reply stating that a Review Gate suggestion is queued in the MAGA bottom-bar pill (`✦ 请求审查`) for user confirmation (and note if automatic review paused at the quota floor).
     - `"run_swarm"` → Proceed to **Steps 1–4** using the returned `recommendedModelId` and `workerName` (or `codex_review` directly when `dispatchTool === "codex_review"`).

1. **Live Quota Check (Hook & Semantic Auto Paths Only)**:
   - On `[MAGA Review Gate]` / `[MAGA Opus Gate]` hooks or `"run_swarm"` preflight results for `review-opus`, call `swarm` with `action: "models", all: true` to confirm live `quota_remaining` for `claude-opus-5-5-high` (`High` effort).
   - **Strict No Auto-Substitution**: When `claude-opus-5-5-high` hits its quota floor (e.g., weekly `<= 15%` or 5h `< 20%` or exhausted), **pause automatic triggers and surface the manual dock pill** so the user decides — **never auto-substitute Opus with Carbon or Codex**.

2. **Spawn or Reuse One Model-Scoped Worker (`review-opus`)**:
   - Do **NOT** add `narrator` or `monitor` workers.
   - Always scope the worker name to `review-opus` with `model: "claude-opus-5-5-high"`.
   - If this conversation already has a `waiting` worker named `review-opus`, check via `swarm{action: "status"}` (only if a swarm is already active) and wake it incrementally with `post_message` to preserve prompt cache.
   - If a worker with that base name was already `killed` earlier in the same conversation, suffix `-2` / `-3` (e.g., `review-opus-2`), as `swarm add` rejects previously killed names.
   - Otherwise spawn one worker:
     ```
     swarm{
       action: "add",
       name: "review-opus",
       model: "claude-opus-5-5-high",
       brief: "..."
     }
     ```
   - **Evidence-First Brief & Exploration Budget**:
     - Omit `fork` for `plan`, `risk`, `stop`, and `review` gates; pass `fork: "coordinator"` **only** for `debug` escalation when warm multi-turn failure context is essential.
     - Include the **exact active worktree absolute path** (and base branch if diffing), passing test/invariant ledger, claim-anchored `git diff -U3` hunks centered on `file:line` claims (avoiding alphabetical head-truncation), live observation artifacts when applicable (probe output, screenshots, pulse status), explicit `Escape Valve` (`<= 2` paths), Minority/Loser Steelman, and Omitted Context Manifest.
     - When writing briefs to disk before spawning, assert `stat.size > 0` and required section headers exist before invoking `swarm add`.
     - Require the worker to batch parallel `read_file` / combined read-only shell checks within a **<= 3 tool-call turn budget** and keep its output under **500 words**.

3. **Mandatory Read-Only + `post_message` Brief Contract**:
   - Forbid file edits, writes, and destructive shell commands.
   - Require the worker to call `post_message` starting with `@coordinator [done]` — **never** write *"Do NOT call any tools"*, because `post_message` is a tool!
   - **Match Brief Framing to Task Mode** (avoid using a defensive audit template on creative/product work):
     - *Code / Security / Release Audit*: `Verdict` (`APPROVE` | `REVISE` | `HOLD`), `P0 / P1 / P2` (`<= 3` P2 items, concise `file:line`, failure scenario, minimal fix), **Assumption Falsification** (what real observation would falsify the riskiest external-boundary assumption; what outside-diff host/data contract could fail silently), plus a 1-line **Friction Check** (flag any rule/gate adding ceremony without real safety value).
     - *Product / Strategy Brainstorm*: frame the worker as a **bold product co-architect**, prohibit citing internal invariants during Round-1 ideation, ask for `>= 3` high-user-value proposals and *"what is the highest-impact thing we are too timid to build?"*; evaluate feasibility in Round 2.
     - *Autonomous / Overnight Shipping*: select from the user's stated priorities or product backlog—never default to zero-behavior-change housekeeping solely because it is mechanically verifiable.

4. **Warm Reuse, Summary, Retire & Clear**:
   - Remember board tools (`post_message`, `read_board`, `swarm_wait`) arrive one turn *after* the first `swarm add` — end your turn with the exact `open_board` line returned by `swarm add` so its `@coordinator` post wakes you.
   - When `@coordinator [done]` arrives, present a concise summary of the reviewer's Verdict and which P0/P1 findings are adopted or deferred.
   - **Warm reuse (`waiting` costs 0 tokens)**: Keep the `waiting` reviewer alive across P0/P1 re-verifications and multi-stage checkpoints within the same conversation, and send only the fix diff delta via `post_message` so prompt cache stays warm.
   - Only when all review checkpoints for the task are completely finished: call `swarm{action: "kill", name: "<active-worker-name>"}` AND run:
     ```bash
     node ~/.gemini/config/plugins/maga-opus-gate/hooks/gate-check.mjs --clear --cid "<Conversation ID>" --dir "<active worktree path>"
     ```
