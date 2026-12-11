# Architecture, Platform Limits & Troubleshooting

## Zero-Invasive Runtime Architecture

AGY Studio runs as a local companion layer alongside Google Antigravity Desktop using a background daemon, CDP runtime injection, and standalone user-space plugins — without patching the official application bundle, so official Antigravity updates continue working normally.

- **Managed by AGY Studio**:
  - `~/.gemini/antigravity/anti-claude/` (compiled UI/PWA bundles, preferences, local telemetry caches, `lineage-v4/` working memory, `wallpapers/`, and repository policies)
  - User-level background daemon (`com.antigravity.anti-claude.daemon.plist` on macOS; `AGYStudioDaemon` Scheduled Task on Windows)
  - Standalone managed plugins under `~/.gemini/config/plugins/` (5 default, plus optional `maga-fast-io` and `maga-codex`)
- **Untouched (0 bytes modified)**:
  - Official binaries and archives (`/Applications/Antigravity.app`, `Antigravity.exe`, `app.asar`)
  - `~/.gemini/config/config.json`, `~/.gemini/antigravity/antigravity_state.pbtxt`, and your personal `~/.gemini/AGENTS.md`
  - Conversation SQLite databases (`~/.gemini/antigravity/conversations/*.db`), opened strictly read-only (`PRAGMA query_only = ON`) with `-wal`/`-shm` sidecar awareness and isolated temp-copy fallback on active databases so Studio never contends with desktop writes
- **Pure-DOM UI**: Desktop modules (`studio/modules/`) and Remote PWA (`remote/pwa/`) render exclusively via native DOM APIs (`0` `innerHTML` calls), keeping live streaming updates clean alongside Antigravity's React tree.

---

## Host Version Baseline & Safe-Mode Fallback

UI attachment and live telemetry rely on Antigravity Desktop DOM, React Fiber, and local SQLite contracts:

- **Tested baseline**: compatible with Antigravity Desktop **`2.33–2.39`**, daily-tested on macOS **`2.39.0`**.
- **Automatic host-drift safe mode**: when the daemon detects an unseen host version on startup, it probes core contracts once (`npm run probe:host`). If critical DOM, Fiber, or SQLite checks fail twice consecutively, Studio switches into read-only **`safeMode`**, suspending UI injection and background writes so vanilla Antigravity stays unaffected.

Check or exit safe mode anytime:

```bash
node studio/cli.mjs safe-mode status
node studio/cli.mjs safe-mode off
```

---

## Local-First Privacy Boundaries

- **Zero telemetry**: no analytics, cloud relay, or third-party data collection; all caches, receipts, and working memory remain local.
- **Zero LLM calls for core features**: quota tracking, evidence receipts, workspace hygiene, and `Learn` rule distillation run deterministically offline. Only optional cold-start AI project suggestions use your own Gemini API key (sending compact scrubbed project summaries).
- **Raw thinking stays local**: remote streams strip raw chain-of-thought (`stripThinking: true`).
- **Desktop-only merges**: Git branch merges into `main` must be confirmed on the desktop client, and `pushOrigin` defaults to `false`.

---

## Platform Status & Known Limitations

- **macOS (Apple Silicon / Intel)**: daily-tested on Antigravity Desktop `2.39.0` with Node.js `>= 22`.
- **Windows 10/11 (x64 / ARM64)**: passes automated CI checks (including Lite mode without glass blur and Named Pipe IPC), but has not yet had long-term real-machine verification.
- **Linux**: not supported yet.
- **Host coupling**: major Antigravity Desktop UI rewrites may temporarily trigger safe mode until selectors are updated.

---

## Compatibility & Troubleshooting

- **Other ecosystem plugins**: `agy-capsule` is built in (`studio/modules/capsule-picker.mjs`); `agy-fast` can coexist; avoid running `agy-powertools` at the same time since both modify composer and footer containers.
- **Quick recovery & toggle commands**:
  ```bash
  npm run doctor       # Inspect daemon, CDP status, host contract & proxy hints
  npm run probe:host   # Re-verify Antigravity DOM, Fiber & SQLite contracts
  npm run studio:off   # Temporarily return to vanilla Antigravity
  npm run studio:on    # Re-enable AGY Studio
  npm run rollback     # Roll back to the previous deployed bundle snapshot
  ```
- **Studio UI missing after restarting Antigravity**:
  1. Run `npm run probe:host` to check for host-version drift or active `safeMode`.
  2. Run `npm run doctor` and confirm `cdpStatus` and `daemonPointsToStudio`.
  3. On Windows with `-NoAutoRelaunch`, launch via the **Antigravity (AGY Studio)** Start Menu shortcut so `--remote-debugging-port=0` is enabled.
- **`Error Loading Models` or proxy `EOF`**: inspect `proxyDiagnostics` in `npm run doctor`; restarts preserve active proxy environment variables automatically without writing credentials to disk.
