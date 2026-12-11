# 架构边界、已知限制与故障排查

## 运行时边界（管什么 / 不碰什么）

- **仅管理的路径**：
  - `~/.gemini/antigravity/anti-claude/`（编译产物、配置项、本地统计缓存、`lineage-v4/` 工作记忆、`wallpapers/` 自定义壁纸与仓库策略）
  - 用户级后台守护进程（macOS LaunchAgent `com.antigravity.anti-claude.daemon.plist` / Windows 计划任务 `AGYStudioDaemon`）
  - `~/.gemini/config/plugins/` 下的受管插件（5 个默认，以及可选的 `maga-fast-io` 和 `maga-codex`）
- **严格只读与零改动**：
  - 官方客户端二进制及资源包（`/Applications/Antigravity.app`、`Antigravity.exe`、`app.asar` 保持 `0 bytes` 修改）
  - `~/.gemini/config/config.json`、`~/.gemini/antigravity/antigravity_state.pbtxt` 与个人 `~/.gemini/AGENTS.md`
  - 历史对话数据库（`conversations/*.db`，只读打开并按 `-wal`/`-shm`/`-journal` 存在情况安全降级）

---

## 已知限制（Known Limitations）

1. **暂不支持 Linux**：当前维护与双端 CI 回归覆盖 macOS 与 Windows 10/11（需 Node.js `>= 22`）。
2. **依赖桌面宿主内部结构**：界面与统计能力基于 Antigravity Desktop `2.36.x` 契约，遇到跨大版本 DOM / Fiber 改版可能暂退安全模式等待适配。
3. **在桌面端确认分支合入**：Remote PWA 与 Android 支持审阅、审批与发送指令。
4. **项目冷启动 AI 建议**：开启后需使用你自己的 Gemini API Key 发送脱敏项目摘要（其余用量、回执、经验提炼均完全离线零 LLM）。

---

## 宿主漂移安全模式（Host-Drift Safe-Mode）

守护进程在发现未知宿主新版本时会自动运行一次探针（`npm run probe:host`）。当关键 DOM、Fiber 或 SQLite 契约连续两次探测失效时，系统自动熔断进入只读 **`safeMode`**：停用界面注入与后台自动压缩写入，保障官方客户端丝毫不受拖累。

查看或手动恢复命令：

```bash
node studio/cli.mjs safe-mode status
node studio/cli.mjs safe-mode off
```

---

## 插件兼容矩阵与常见排障

- **同类生态插件**：`agy-capsule` 已内置集成，无需重复安装；`agy-fast` 可共存；请勿与 `agy-powertools` 同时启用（两者会争夺同一底部输入区容器）。
- **重启客户端后增强界面未挂载**：
  1. 执行 `npm run probe:host` 检查宿主契约是否命中漂移；
  2. 执行 `node studio/cli.mjs doctor` 核对 `cdpStatus` 与 `daemonPointsToStudio`；
  3. Windows 若安装了 `-NoAutoRelaunch`，请从开始菜单 **Antigravity (AGY Studio)** 快捷方式启动以确保携带 `--remote-debugging-port=0`。
- **代理环境报 `Error Loading Models` 或 `EOF`**：运行 `node studio/cli.mjs doctor` 查看 `proxyDiagnostics.hint`；冷重启会完整保留当前代理环境变量且不落盘任何凭据。
