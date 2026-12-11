# Architecture Boundaries, Known Limitations & Troubleshooting

## Runtime Boundaries (What Changes vs. What Never Changes)

- **Managed strictly by AGY Studio**:
  - `~/.gemini/antigravity/anti-claude/` (compiled bundles, preferences, local telemetry caches, working memory under `lineage-v4/`, custom wallpapers under `wallpapers/`, repository policies)
  - User-level daemon (`com.antigravity.anti-claude.daemon.plist` on macOS, `AGYStudioDaemon` Scheduled Task on Windows)
  - 7 managed plugins under `~/.gemini/config/plugins/` (5 default, plus optional `maga-fast-io` and `maga-codex`)
- **Strictly Untouched (0 bytes modified)**:
  - Official client binaries (`/Applications/Antigravity.app`, `Antigravity.exe`, `app.asar`)
  - `~/.gemini/config/config.json`, `~/.gemini/antigravity/antigravity_state.pbtxt`, and `~/.gemini/AGENTS.md`
  - Conversation databases (`~/.gemini/antigravity/conversations/*.db` — opened strictly read-only with `PRAGMA query_only = ON`, `-wal`/`-shm`/`-journal` sidecar awareness, isolated temp-copy fallback for live WAL databases, and `?immutable=1` on idle DBs)

---

## Pure-DOM & Bundle Guardrails

- **100% Pure-DOM Desktop & PWA Rendering**: `studio/modules/`, `user/src/`, and `remote/pwa/` construct UI strictly through DOM APIs (`0` `innerHTML` usage), preventing unsafe HTML interpolation and keeping streaming updates React-safe.
- **Automated CSS/JS Bundle-Size & `!important` Ratchets**: Static architecture invariants enforce minified size budgets for desktop JS/CSS and Remote PWA bundles alongside CSS `!important` ceilings so updates stay lean over time.
- **Read-Only SQLite `-wal`/`-shm` Temp-Copy Hardening**: Shared daemon and hook readers enforce `PRAGMA query_only = ON` with `-wal`/`-shm` sidecar pre-checks and isolated temp-copy fallback on active databases so Studio never contends with Antigravity Desktop writes.

---

## Known Limitations

1. **No Linux support yet**: Tested and packaged for macOS (Apple Silicon / Intel) and Windows 10/11 (x64 / ARM64) on Node.js `>= 22`.
2. **Coupled to desktop internals**: UI attachment relies on Antigravity Desktop DOM, React Fiber, and local SQLite contracts (`2.33–2.39` baseline; live-verified on macOS `2.39.0`).
3. **Desktop-only write landings**: Confirm Git branch merges in the desktop client.
4. **Cold-start AI project suggestions**: Requires your own Gemini API key (only sends compact scrubbed summaries; core quota, receipt, and distillation features use zero LLM calls).

---

## Host-Drift Safe-Mode & Maintenance

On daemon startup against an unseen host version, `host-tripwire.mjs` probes critical host contracts once (`npm run probe:host`). If critical DOM, Fiber, or SQLite contracts fail across two consecutive checks, Studio engages read-only **`safeMode`**, suspending UI injection and background writes while leaving Antigravity Desktop fully usable.

Inspect or manually reset safe mode:

```bash
node studio/cli.mjs safe-mode status
node studio/cli.mjs safe-mode off
```

---

## Compatibility & Proxy Troubleshooting

- **Other ecosystem tools**: `agy-capsule` is already integrated (`studio/modules/capsule-picker.mjs`); `agy-fast` can coexist if desired; avoid running `agy-powertools` simultaneously as both mutate composer/footer containers.
- **UI missing after an Antigravity restart**:
  1. Run `npm run probe:host` to check whether a host update changed DOM or Fiber shapes.
  2. Run `node studio/cli.mjs doctor` and confirm `cdpStatus` and `daemonPointsToStudio`.
  3. On Windows with `-NoAutoRelaunch`, launch via the **Antigravity (AGY Studio)** Start Menu shortcut so `--remote-debugging-port=0` is set.
- **`Error Loading Models` / proxy `EOF`**: inspect proxy hints in `node studio/cli.mjs doctor` (`proxyDiagnostics`); macOS/Windows bootstrap preserves proxy environment variables automatically without storing credentials.
