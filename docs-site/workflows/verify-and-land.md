# Topbar Verify & Land, Collision Scan & Receipts

Before unlocking the local merge button to `main`, the conversation topbar worktree menu (`#agy-wt-menu`) runs three automatic local checks against the bound worktree—real command exit codes, test integrity, and sibling worktree conflicts—and pairs them with one-click PR summary export and turn-settle nudges (`fleetVerifyMode`).

![Topbar Verify and Land catching a masked rc=1 failure and cross-worktree conflict before unlocking merge](/images/demo-verify-land-v2.webp)

---

## Gate 1 & Gate 2: Real Exit Codes & Test Integrity

To verify test runs directly from execution artifacts, `receipt-service.mjs` and `receipt-transcript.mjs` read the local `transcript_full.jsonl` for the bound worktree and evaluate every recorded command:

1. **Real exit-code check**: inspects actual `run_command` exit statuses and catches masked shell patterns such as `npm test || true`, `cmd; echo ok`, or piped commands where a failing test stage was swallowed.
2. **Test integrity check (`test-anticheat.mjs`)**: scans the git diff for deleted test cases, newly introduced `skip`/`todo` markers (including Python `pytest`/`unittest` `skip`/`xfail`), or weakened assertions, and marks independent reviewer provenance (`Cross-Model ✓`).

| Receipt State | Meaning |
| :--- | :--- |
| `passed` | Latest matching test command exited `0` after the last file edit. |
| `failed` | Latest test command exited non-zero or failed inside a chained/piped stage. |
| `unverified_after_edit` | Files were modified after the most recent passing test run. |
| `no_tests` | No matching test command execution was recorded in the worktree. |

---

## Gate 3: Sibling Worktree Collision Scan

Inside `#agy-wt-menu`, Collision Radar runs a read-only check across all active sibling worktrees in the same repository before you land:

- Compares fork-point diffs from `git merge-base` and filters identical blobs to eliminate cherry-pick and stacked-branch false positives.
- Runs a non-mutating, in-memory `git merge-tree --write-tree` conflict probe against overlapping paths.
- Flags overlapping files upfront as **Live Edit** (same file actively edited in another worktree) or **Merge Conflict** (conflicting hunks that would fail a clean merge).

---

## Atomic Local Merge, PR Summary & Explicit Push

Once the three pre-merge gates clear, `#agy-wt-menu` unlocks local landing (`landWorktreeFromReceipt`) alongside worktree switching and PR export:

- **Optimistic lock & clean-tree checks**: verifies the target branch matches its 40-character `HEAD` SHA, and refuses to land worktrees with uncommitted changes (`worktree_dirty`) or an active running session.
- **Atomic Merge (`--no-ff`) or Squash**: runs your repository's local git hooks and rolls back atomically on merge or pre-commit failure without disturbing unrelated workspace state.
- **1-click Markdown PR summary**: copies a structured Markdown summary of verified commands, exit codes, and changed files to the clipboard for GitHub PR descriptions.
- **Explicit push checkbox**: `pushOrigin` defaults to `false`; Studio never runs `git push` unless you explicitly tick the push checkbox in the menu.

![Topbar worktree menu for switching and landing isolated branches](/images/demo-git-worktree-v2.webp)

---

## Turn-Settle Verify Nudge (`fleetVerifyMode`)

When a linked worktree session finishes a turn and returns to idle at the composer, `verify-land-signal.mjs` updates the bottom **Autonomy** capsule according to `fleetVerifyMode`:

| Mode | Default Preset | Behavior on Settled Turn |
| :--- | :--- | :--- |
| `off` | `solo` | Stays quiet; open `#agy-wt-menu` whenever you want to verify or land. |
| `semi` | `guarded` | Displays a compact verify/land reminder pill when the worktree has unlanded changes. |
| `auto` | `fleet` | Refreshes verification readiness automatically and highlights the landing entry on clean settled turns. |
