# CLI Commands, Shortcuts & Preferences Schema

All tables below are automatically synced from `package.json`, CLI entrypoints, and `studio/shared/prefs-schema.mjs` on every docs build.

---

## CLI Entrypoints & Scripts (Auto-Generated)

<!-- BEGIN GENERATED:CLI -->
### `studio/cli.mjs` Subcommands

| Command | Purpose |
| :--- | :--- |
| `node studio/cli.mjs install` | Build & install daemon from this repo + deploy studio + sync plugins |
| `node studio/cli.mjs plan` | Print install surface & boundary manifest without modifying files |
| `node studio/cli.mjs deploy` | Rebuild & hot-deploy studio JS/CSS bundle into live user/ directory |
| `node studio/cli.mjs doctor` | Verify daemon, plist, CDP, usage stats, bundle markers & config |
| `node studio/cli.mjs rollback` | Strip studio blocks, remove managed plugins & restore stock defaults |
| `node studio/cli.mjs off \| on` | Pause or resume AGY Studio UI injection without uninstalling |
| `node studio/cli.mjs safe-mode` | Inspect or clear host-drift read-only safe mode (status\|off\|on) |
| `node studio/cli.mjs learn` | Distill cross-session pivots & mid-chat corrections into a Learn Pack |
| `node studio/cli.mjs maintain` | Inspect daily/weekly maintenance digest or safely archive stale/merged chats |
| `node studio/cli.mjs remote <subcmd>` | Manage AGY Studio Remote gateway & paired devices (on\|off\|status\|pair\|devices\|revoke) |

### Standalone CLI Entrypoints

| Entrypoint | Scope |
| :--- | :--- |
| `studio/cli.mjs` | Unified installer, deploy, doctor, learn & remote CLI |
| `studio/wt-cli.mjs` | Repo-local worktree lifecycle (`wt:list`, `wt:new`, `wt:clean`) |
| `studio/plugin/maga-git-workflow/bin/wt.mjs` | Global worktree helper across any Antigravity Git repository |
| `studio/remote-cli.mjs` | Loopback remote gateway lifecycle & device pairing |
| `scripts/build-android-apk.mjs` | Build & locally sign `AGY-Studio-Remote.apk` (JDK 17 + Android SDK) |
| `cli/statusline.mjs` | Zero-dependency terminal status line for Antigravity CLI (`agy`) |

### `package.json` npm Scripts

| npm Script | Underlying Command |
| :--- | :--- |
| `npm run build` | `npm run build:hooks && npm run build:user && npm run build:remote` |
| `npm run test` | `npm run build && node --test "test/*.test.mjs"` |
| `npm run test:invariants` | `node --test test/invariants.static.test.mjs test/ultra-quality-invariants.test.mjs test/architecture.invariants.test.mjs` |
| `npm run test:smoke` | `node scripts/ci/smoke-prebuilt.mjs` |
| `npm run test:ui:chrome` | `node scripts/ui-e2e/run.mjs` |
| `npm run test:coverage` | `npm run build && node scripts/ci/coverage-report.mjs` |
| `npm run install-all` | `npm run build:user && node studio/cli.mjs install` |
| `npm run build:hooks` | `node studio/build-hooks.mjs` |
| `npm run build:user` | `node -e "import('./studio/build.mjs').then(m => m.buildUserCustomJs()).then(r => console.log(JSON.stringify({ ok: true, bytes: r.bytes })))"` |
| `npm run build:remote` | `node -e "import('./studio/build.mjs').then(m => m.buildRemotePwa()).then(r => console.log(JSON.stringify({ ok: true, outDir: r.outDir, files: r.files })))"` |
| `npm run build:android` | `node scripts/build-android-apk.mjs` |
| `npm run deploy` | `node studio/cli.mjs deploy` |
| `npm run doctor` | `node studio/cli.mjs doctor` |
| `npm run probe:host` | `node studio/probe-host.mjs` |
| `npm run learn` | `node studio/cli.mjs learn` |
| `npm run smoke:live` | `node studio/smoke-live.mjs` |
| `npm run probe:live` | `node studio/probe-live.mjs` |
| `npm run probe:shadow` | `node studio/shadow-e2e.mjs` |
| `npm run probe:organic` | `node studio/probe-organic-trigger.mjs` |
| `npm run studio:off` | `node studio/cli.mjs off` |
| `npm run studio:on` | `node studio/cli.mjs on` |
| `npm run rollback` | `node studio/cli.mjs rollback` |
| `npm run setup:hooks` | `node studio/setup-hooks.mjs` |
| `npm run wt:list` | `node studio/wt-cli.mjs list` |
| `npm run wt:new` | `node studio/wt-cli.mjs new` |
| `npm run wt:clean` | `node studio/wt-cli.mjs clean` |
| `npm run release:pack` | `node studio/pack-release.mjs` |
| `npm run release:pack:win` | `node studio/pack-release.mjs --platform windows` |
| `npm run release:pack:all` | `node studio/pack-release.mjs --platform all` |
| `npm run capture:chrome-fixture` | `node studio/capture-chrome-fixture.mjs` |
<!-- END GENERATED:CLI -->

---

## Studio Preferences Schema (Auto-Generated)

<!-- BEGIN GENERATED:PREFS -->
### Autonomy Presets (`AUTONOMY_PROFILE_PRESETS`)

| Preset | Review Gate (`opusGateMode`) | Auto-Compact (`autoCompactMode`) | Triggers (`autoCompactTriggers`) | Settle Verify (`fleetVerifyMode`) |
| :--- | :--- | :--- | :--- | :--- |
| `solo` | `off` | `semi` | `longTimer` | `off` |
| `guarded` | `semi` | `semi` | `longTimer, modelRequest` | `semi` |
| `fleet` | `semi` | `auto` | `longTimer, modelRequest, highWater` | `auto` |

### Studio Preferences v3 (`studio-prefs.json`)

| Key | Default | Allowed Values / Type |
| :--- | :--- | :--- |
| `modelEffortPicker` | `true` | `boolean` |
| `showEffortBar` | `true` | `boolean` |
| `showModelDots` | `true` | `boolean` |
| `hideModelTags` | `true` | `boolean` |
| `hideDefaultEffort` | `true` | `boolean` |
| `customizeModelList` | `false` | `boolean` |
| `hiddenModels` | `[]` | `array` |
| `defaultTierByFamily` | `{"Gemini 4 Neon":"high"}` | `object` |
| `effortTheme` | `auto` | `auto` · `gemini` · `claude` · `codex` |
| `geminiTheme` | `physical` | `physical` · `ribbon` · `nebula` |
| `claudeTheme` | `matrix` | `matrix` · `bars` · `spark` |
| `codexTheme` | `nebula` | `nebula` · `beam` · `orb` |
| `effortTicks` | `highlight` | `highlight` · `dim` · `hidden` |
| `orchestratorMode` | `dock` | `follow` · `dock` · `custom3d` |
| `orchestrator3dStyle` | `helix` | `chamber` · `helix` · `orbital` |
| `orchestratorIcon` | `prism` | `prism` · `gravity` · `semicircle` · `none` |
| `autonomyProfile` | `guarded` | `solo` · `guarded` · `fleet` |
| `hideThinkingProse` | `true` | `boolean` |
| `collapseToolDetails` | `true` | `boolean` |
| `stepPlanDockEnabled` | `true` | `boolean` |
| `quarantineEosLeaks` | `true` | `boolean` |
| `resumeBannerEnabled` | `true` | `boolean` |
| `overviewUsageEnabled` | `true` | `boolean` |
| `overviewUsageDefaultPeriod` | `day` | `day` · `week` · `month` |
| `quotaDisplayMode` | `used` | `used` · `remaining` |
| `subagentFooterEnabled` | `true` | `boolean` |
| `sidebarProjectCapEnabled` | `true` | `boolean` |
| `sidebarProjectMaxPerProject` | `4` | `number` |
| `sidebarProjectMaxTotal` | `8` | `number` |
| `sidebarProjectSortMode` | `recent` | `recent` · `fixed` · `name` · `usage` |
| `sidebarProjectSortCooldownSec` | `300` | `number` |
| `opusGateMode` | `semi` | `off` · `semi` · `auto` |
| `opusGateModel` | `opus` | `opus` · `codex` |
| `opusGateMinQuota5hPct` | `20` | `number` |
| `opusGateMinQuotaWeeklyPct` | `15` | `number` |
| `opusGateMaxAutoPerSession` | `2` | `number` |
| `opusGateCheckpoints` | `{"plan":true,"risk":true,"debug":true,"stop":true}` | `object` |
| `codexPluginEnabled` | `false` | `boolean` |
| `codexExecEnabled` | `false` | `boolean` |
| `codexRelayAllowedRepos` | `[]` | `array` |
| `autoCompactMode` | `semi` | `off` · `semi` · `auto` |
| `autoCompactThresholdPct` | `50` | `number` |
| `autoCompactMinWaitSec` | `300` | `number` |
| `autoCompactHighWaterPct` | `0` | `number` |
| `autoCompactHighWaterTokens` | `0` | `number` |
| `autoCompactEosLeakGuard` | `true` | `boolean` |
| `autoCompactTriggers` | `{"longTimer":true,"modelRequest":true,"highWater":false}` | `object` |
| `anchorsMode` | `semi` | `off` · `semi` |
| `fleetVerifyMode` | `semi` | `off` · `semi` · `auto` |
| `maintenanceDigestEnabled` | `true` | `boolean` |
| `motionLevel` | `full` | `full` · `reduced` · `off` |
| `appearanceWallpaper` | `none` | `none` · `wp-01` · `wp-02` · `wp-03` · `wp-04` · `wp-05` · `wp-06` · `wp-07` · `wp-08` · `wp-09` · `wp-10` · `custom` |
| `appearanceWallpaperOpacity` | `35` | `number` |
| `appearanceWallpaperBlur` | `8` | `number` |
| `appearanceWallpaperDim` | `35` | `number` |
| `appearanceRadiusScale` | `default` | `compact` · `default` · `rounded` |
| `appearanceAccent` | `default` | `default` · `terracotta` · `indigo` · `emerald` · `rose` · `amber` · `mono` |
| `uiModules` | `{"i18n":false,"claudeUxStepUnfold":true,"claudeUxCodeFold":true,"claudeUxHideSidebarProjects":false,"claudeUxContextRing":true,"claudeUxProjects":true,"claudeUxCustomizations":true}` | `object` |
| `cjkFontScale` | `null` | `string` · `null` |
| `uiState` | `{}` | `object` |
<!-- END GENERATED:PREFS -->

---

## Keyboard Shortcuts & Terminology Glossary

- **Composer In-Bubble Edit**: click any prior user message in the conversation stream to edit inline without discarding downstream replies until you confirm **Resend**.
- **Remote Shortcut (`Ctrl/Cmd + Enter`)**: sends the prompt in Remote PWA composer.
- **Internal Architecture Terms**:
  - *Desktop Cockpit & Appearance Studio*: `studio/modules/*`, `user/src/*`, `MagaKernel` single root observer, `~/.gemini/antigravity/anti-claude/wallpapers/`.
  - *Verify & Land / Collision Radar*: `verify-land-service.mjs`, `receipt-service.mjs`, `test-anticheat.mjs`, `inbox-git-scan.mjs`.
  - *Lineage Working Memory v4*: `lineage-anchors-v4.mjs`, `lineage-charter.mjs`, `maga-anchors` `anchor_record` MCP (`lineage-v4/`).
  - *Workspace Hygiene v2 & Rule Distillation*: `maintenance-service.mjs`, `maintenance-hygiene.mjs`, `learn-harvest.mjs`, `learn-pack-service.mjs`.
