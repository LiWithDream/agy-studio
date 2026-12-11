# 运行机制、平台现状与故障排查

## 零侵入运行机制

AGY Studio 通过本机后台守护进程、启动后 CDP 注入脚本和独立用户态插件运行，不改动官方 Antigravity 安装包，官方客户端照常更新。

- **AGY Studio 管理的本地路径**：
  - `~/.gemini/antigravity/anti-claude/`（编译后的界面与 PWA 产物、偏好设置、本地统计缓存、`lineage-v4/` 工作记忆、`wallpapers/` 壁纸与仓库策略）
  - 用户级后台守护进程（macOS 为 LaunchAgent `com.antigravity.anti-claude.daemon.plist`；Windows 为计划任务 `AGYStudioDaemon`）
  - `~/.gemini/config/plugins/` 下的独立受管插件（5 个默认，另含可选 `maga-fast-io` 与 `maga-codex`）
- **零改动与只读边界（`0 bytes` 修改）**：
  - 官方客户端二进制与资源包（`/Applications/Antigravity.app`、`Antigravity.exe`、`app.asar`）
  - `~/.gemini/config/config.json`、`~/.gemini/antigravity/antigravity_state.pbtxt` 与个人 `~/.gemini/AGENTS.md`
  - 对话数据库（`~/.gemini/antigravity/conversations/*.db`）严格以只读方式打开（`PRAGMA query_only = ON`），配合 `-wal`/`-shm` 旁路检查与活跃库临时副本只读回退，不与桌面端争抢写锁
- **纯 DOM 渲染**：桌面端扩展模块（`studio/modules/`）与 Remote PWA（`remote/pwa/`）全程使用原生 DOM API 构建界面（`0` 处 `innerHTML`），与宿主 React 树稳定共存。

---

## 宿主版本基线与安全模式降级

界面挂载与实时统计依赖 Antigravity Desktop 的 DOM、React Fiber 与本地 SQLite 结构：

- **兼容基线**：支持 Antigravity Desktop **`2.33–2.39`**，其中 macOS **`2.39.0`** 为日常实测版本。
- **宿主漂移自动降级**：守护进程遇到未记录的新宿主版本时会自动执行一次探针（`npm run probe:host`）。若关键 DOM、Fiber 或 SQLite 检查连续两次失败，系统自动切入只读 **`safeMode`**，暂停界面注入与后台写入，确保官方客户端本身完全不受影响。

随时查看或退出安全模式：

```bash
node studio/cli.mjs safe-mode status
node studio/cli.mjs safe-mode off
```

---

## 本地优先与隐私边界

- **零遥测上报**：不包含任何分析埋点或云端中继，统计缓存、回执与工作记忆全部保存在本机。
- **核心功能零 LLM 调用**：额度监控、测试回执、工作区整理与 `Learn` 经验提炼均在本地确定性离线完成；仅可选的项目冷启动 AI 建议需填写你自己的 Gemini API Key（只发送脱敏后的精简项目摘要）。
- **原始思维链仅留本机**：发往远程客户端的消息默认剥离原始思维链（`stripThinking: true`）。
- **合入仅限桌面端**：合入 `main` 分支只能在桌面端确认，`pushOrigin` 默认关闭。

---

## 平台支持与已知限制

- **macOS（Apple Silicon / Intel）**：在 Antigravity Desktop `2.39.0` 与 Node.js `>= 22` 上日常实测。
- **Windows 10/11（x64 / ARM64）**：自动化 CI 全绿（含零模糊流畅模式与 Named Pipe IPC），尚未经过长期实机验证。
- **Linux**：暂不支持。
- **宿主结构耦合**：官方客户端遇到跨大版本 DOM / Fiber 改版时，可能暂时回退安全模式等待适配。

---

## 兼容性与常见故障排查

- **同类生态插件**：`agy-capsule` 已内置集成，无需重复安装；`agy-fast` 可共存；请勿与 `agy-powertools` 同时启用（两者会修改同一输入区与底栏容器）。
- **常用诊断与恢复命令**：
  ```bash
  npm run doctor       # 检查守护进程、CDP 状态、宿主契约与代理诊断
  npm run probe:host   # 重新探测 Antigravity DOM、Fiber 与 SQLite 契约
  npm run studio:off   # 临时切回原版 Antigravity
  npm run studio:on    # 重新启用 AGY Studio
  npm run rollback     # 回滚到上一次部署的产物快照
  ```
- **重启 Antigravity 后增强界面未出现**：
  1. 运行 `npm run probe:host` 检查是否因宿主版本变动进入了 `safeMode`。
  2. 运行 `npm run doctor` 核对 `cdpStatus` 与 `daemonPointsToStudio`。
  3. Windows 若安装了 `-NoAutoRelaunch`，请从开始菜单 **Antigravity (AGY Studio)** 快捷方式启动以确保携带 `--remote-debugging-port=0`。
- **出现 `Error Loading Models` 或代理 `EOF`**：运行 `npm run doctor` 查看 `proxyDiagnostics` 提示；重启会自动继承当前代理环境变量，不会将凭据写入磁盘。
