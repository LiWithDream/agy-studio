# CLI、快捷键与配置项参考

下方命令行清单与配置 Schema 在每次构建文档站时直接从仓库源码和 `studio/shared/prefs-schema.mjs` 自动提取生成，避免文档版本漂移。

---

## CLI 命令与 npm 脚本（自动生成）

<!-- BEGIN GENERATED:CLI -->
### `studio/cli.mjs` 子命令

| 命令 | 用途 |
| :--- | :--- |
| `node studio/cli.mjs install` | Build & install daemon from this repo + deploy studio + sync plugins |
| `node studio/cli.mjs plan` | Print install surface & boundary manifest without modifying files |
| `node studio/cli.mjs deploy` | Rebuild & hot-deploy studio JS/CSS bundle into live user/ directory |
| `node studio/cli.mjs doctor` | Verify daemon, plist, CDP, usage stats, bundle markers & config |
| `node studio/cli.mjs config` | Inspect or update effective AGY Studio config (get\|list\|set\|reset) |
| `node studio/cli.mjs rollback` | Strip studio blocks, remove managed plugins & restore stock defaults |
| `node studio/cli.mjs off \| on` | Pause or resume AGY Studio UI injection without uninstalling |
| `node studio/cli.mjs safe-mode` | Inspect or clear host-drift read-only safe mode (status\|off\|on) |
| `node studio/cli.mjs remote <subcmd>` | Manage AGY Studio Remote gateway & paired devices (on\|off\|status\|pair\|devices\|revoke) |

### 独立命令行工具

| 脚本路径 | 说明 |
| :--- | :--- |
| `studio/cli.mjs` | 统一安装、热部署、体检、经验提炼与远程网关控制 |
| `studio/wt-cli.mjs` | 仓内 Worktree 生命周期命令（列出、新建、清理） |
| `studio/plugin/maga-git-workflow/bin/wt.mjs` | 面向所有受管仓库的全局 Worktree 管理工具 |
| `studio/remote-cli.mjs` | 回环远程控制网关启停、配对与设备撤销 |
| `scripts/build-android-apk.mjs` | 本地编译并签名 Android 原生客户端 APK |
| `cli/statusline.mjs` | 面向 `agy` 终端的无依赖单行状态栏 |

### `package.json` 常用脚本

| npm 脚本 | 执行内容 |
| :--- | :--- |
| `npm run build` | `npm run build:hooks && npm run build:user && npm run build:remote` |
| `npm run test` | `npm run build && node --import ./test/hermetic-preload.mjs scripts/ci/test-runner.mjs --tier all --skip-build` |
| `npm run test:invariants` | `node scripts/ci/test-runner.mjs --tier invariants` |
| `npm run test:unit` | `node scripts/ci/test-runner.mjs --tier unit` |
| `npm run test:integration` | `node scripts/ci/test-runner.mjs --tier integration` |
| `npm run test:changed` | `node scripts/ci/test-runner.mjs --changed` |
| `npm run test:smoke` | `node scripts/ci/smoke-prebuilt.mjs` |
| `npm run test:ui:chrome` | `node scripts/ui-e2e/run.mjs` |
| `npm run test:coverage` | `npm run build && node scripts/ci/coverage-report.mjs` |
| `npm run install-all` | `node studio/cli.mjs install` |
| `npm run build:hooks` | `node studio/build-hooks.mjs` |
| `npm run build:user` | `node -e "import('./studio/build.mjs').then(m => m.buildUserCustomJs({ allowPrebuilt: false })).then(r => console.log(JSON.stringify({ ok: true, bytes: r.bytes })))"` |
| `npm run build:remote` | `node -e "import('./studio/build.mjs').then(m => m.buildRemotePwa()).then(r => console.log(JSON.stringify({ ok: true, outDir: r.outDir, files: r.files })))"` |
| `npm run build:android` | `node scripts/build-android-apk.mjs` |
| `npm run deploy` | `node studio/cli.mjs deploy` |
| `npm run doctor` | `node studio/cli.mjs doctor` |
| `npm run probe:host` | `node studio/probe-host.mjs` |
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
| `npm run release:check` | `node scripts/ci/release-check.mjs` |
| `npm run verify:release` | `node scripts/ci/release-check.mjs && npm run build && node scripts/ci/check-syntax.mjs && node --import ./test/hermetic-preload.mjs scripts/ci/test-runner.mjs --tier all --skip-build && node scripts/ci/smoke-prebuilt.mjs --verify-release` |
| `npm run release:pack` | `node studio/pack-release.mjs` |
| `npm run release:pack:win` | `node studio/pack-release.mjs --platform windows` |
| `npm run release:pack:all` | `node studio/pack-release.mjs --platform all` |
| `npm run capture:chrome-fixture` | `node studio/capture-chrome-fixture.mjs` |
<!-- END GENERATED:CLI -->

---

## 配置项与默认档位 Schema（自动生成）

<!-- BEGIN GENERATED:PREFS -->
### 自治预设档位（`AUTONOMY_PROFILE_PRESETS`）

| 预设 | 跨模型审查 (`opusGateMode`) | 自动压缩 (`autoCompactMode`) | 触发条件 (`autoCompactTriggers`) | 停稳核验提醒 (`fleetVerifyMode`) |
| :--- | :--- | :--- | :--- | :--- |
| `solo` | `off` | `semi` | `longTimer` | `off` |
| `guarded` | `on` | `semi` | `longTimer, highWater` | `semi` |
| `fleet` | `on` | `auto` | `longTimer, highWater` | `auto` |

### 桌面配置 v3（`studio-prefs.json`）

| 配置键 | 默认值 | 可选枚举 / 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | `boolean` |
| `contextLimit` | `256000` | `number` |
| `contextLimitOverride` | `0` | `number` |
| `modelEffortPicker` | `true` | `boolean` |
| `showEffortBar` | `true` | `boolean` |
| `showModelDots` | `true` | `boolean` |
| `hideModelTags` | `true` | `boolean` |
| `hideDefaultEffort` | `true` | `boolean` |
| `customizeModelList` | `false` | `boolean` |
| `hiddenModels` | `[]` | `array` |
| `defaultTierByFamily` | `{"Gemini 4 Neon":"high"}` | `object` |
| `newChatProjectModel` | `orchestrator:gemini-4-neon-xhigh` | `string` |
| `newChatStandaloneModel` | `gemini-4-hydrogen-high` | `string` |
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
| `autoFoldEvidence` | `true` | `boolean` |
| `resumeBannerEnabled` | `true` | `boolean` |
| `overviewUsageEnabled` | `true` | `boolean` |
| `overviewUsageDefaultPeriod` | `day` | `day` · `week` · `month` |
| `quotaDisplayMode` | `used` | `used` · `remaining` |
| `subagentFooterEnabled` | `true` | `boolean` |
| `sidebarProjectMaxPerProject` | `4` | `number` |
| `sidebarProjectMaxTotal` | `8` | `number` |
| `sidebarProjectSortMode` | `recent` | `recent` · `fixed` · `name` · `usage` |
| `sidebarProjectSortCooldownSec` | `300` | `number` |
| `opusGateMode` | `on` | `off` · `on` |
| `opusGateModel` | `opus` | `opus` · `codex` · `split` |
| `opusGateMinQuota5hPct` | `0` | `number` |
| `opusGateMinQuotaWeeklyPct` | `0` | `number` |
| `opusGateMaxAutoPerSession` | `2` | `number` |
| `opusGateCheckpoints` | `{"plan":true,"risk":true,"stop":true}` | `object` |
| `codexPluginEnabled` | `false` | `boolean` |
| `codexExecEnabled` | `false` | `boolean` |
| `codexExecMinQuotaPct` | `5` | `number` |
| `codexRelayAllowedRepos` | `[]` | `array` |
| `browserPluginEnabled` | `false` | `boolean` |
| `computerUsePluginEnabled` | `false` | `boolean` |
| `browserProfiles` | `[]` | `array` |
| `browserDefaultProfileId` | `` | `string` |
| `browserSlots` | `[]` | `array` |
| `cuaRuntime` | `{"mode":"bounded","allowedApps":[]}` | `object` |
| `autoCompactMode` | `semi` | `off` · `semi` · `auto` |
| `autoCompactThresholdPct` | `80` | `number` |
| `autoCompactMinWaitSec` | `360` | `number` |
| `autoCompactHighWaterPct` | `80` | `number` |
| `autoCompactHighWaterTokens` | `0` | `number` |
| `autoCompactTriggers` | `{"longTimer":true,"modelRequest":false,"highWater":true}` | `object` |
| `anchorsMode` | `semi` | `off` · `semi` |
| `conversationMemoryEnabled` | `true` | `boolean` |
| `fleetDelegationEnabled` | `true` | `boolean` |
| `fastIoRulesEnabled` | `true` | `boolean` |
| `fleetVerifyMode` | `semi` | `off` · `semi` · `auto` |
| `commandGuardMode` | `catastrophic` | `off` · `catastrophic` · `strict` |
| `motionLevel` | `full` | `full` · `reduced` · `off` |
| `appearanceWallpaper` | `none` | `none` · `wp-01` · `wp-02` · `wp-03` · `wp-04` · `wp-05` · `wp-06` · `wp-07` · `wp-08` · `wp-09` · `wp-10` · `custom` |
| `appearanceWallpaperOpacity` | `35` | `number` |
| `appearanceWallpaperBlur` | `8` | `number` |
| `appearanceWallpaperDim` | `35` | `number` |
| `appearanceRadiusScale` | `default` | `compact` · `default` · `rounded` |
| `appearanceAccent` | `default` | `default` · `terracotta` · `indigo` · `emerald` · `rose` · `amber` · `mono` |
| `uiModules` | `{"i18n":false,"claudeUxStepUnfold":false,"claudeUxCodeFold":true,"claudeUxHideSidebarProjects":false,"claudeUxContextRing":true,"claudeUxProjects":true,"claudeUxCustomizations":true,"metrics":true,"composerWaxSeal":false,"deadlockHealer":true,"coldBootHealer":true,"zoomShortcuts":true,"customCss":true,"customJs":true,"claudeUxCollapseAnimation":true,"claudeUxRunningTimer":true,"claudeUxInlineUndo":true,"claudeUxFolderStatus":true,"claudeUxRecentSection":false,"claudeUxOverviewPanel":true}` | `object` |
| `cjkFontScale` | `95` | `string` |
| `uiState` | `{}` | `object` |
| `projectHub` | `{"v":1,"rev":0,"groups":[],"categories":[],"synthesis":{"provider":"disabled","baseUrl":"","model":""}}` | `object` |
| `installEpoch` | `` | `string` |
<!-- END GENERATED:PREFS -->

---

## 常用交互与术语对照

- **原气泡修改提问**：直接点击历史用户消息即可原位修改，在点下确认重发前下方回复始终保留。
- **Remote 快捷键**：Web / 移动端输入框支持 `Ctrl/Cmd + Enter` 发送指令、`Ctrl/Cmd + V` 粘贴截图。
- **用户术语 ↔ 源码内部概念对照**：
  - 桌面驾驶舱与外观工坊：`desktop/*`、`studio/styles/*`、单一 `MagaKernel` 根观察者及 `~/.gemini/antigravity/anti-claude/wallpapers/`。
  - 顶栏核验与碰撞雷达：`verify-land-service.mjs`、`receipt-service.mjs`、`test-anticheat.mjs`、`inbox-git-scan.mjs`。
  - 工作记忆与跨对话交接 v2：`core/daemon/services/{memory-rules-service,handoff-assembler}.mjs`、`maga-anchors`（`anchor` / `memory_note` / `rule_propose`）、`sessions/<cid>.md` 与 `handoff-nonces.json`。
  - 工作区整理：`core/daemon/services/{maintenance-service,maintenance-hygiene}.mjs`。
