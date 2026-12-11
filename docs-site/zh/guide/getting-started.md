# 快速开始

## 环境要求

- **操作系统**：macOS（Apple Silicon / Intel）或 Windows 10/11（x64 / ARM64），暂不支持 Linux
- **运行环境**：Node.js 22+
- **宿主版本**：Google Antigravity Desktop 2.0（兼容 `2.33–2.39`，macOS `2.39.0` 日常实测）

## 1. 让 AI 一句话安装（推荐）

把下面这句话发给 Antigravity 或 Claude Code，它会检查本机环境并按步骤完成安装或更新（安装期间不会关闭当前窗口）：

```text
阅读 https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md 并按步骤为我安装或更新 AGY Studio。
```

## 2. 手动安装（macOS 与 Windows）

在系统终端执行对应命令：

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows 10/11 PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

如果网络或代理受限，可从 [GitHub Releases](https://github.com/LiWithDream/agy-studio/releases) 下载对应系统的预构建压缩包（`agy-studio-v*-macos.tar.gz` 或 `agy-studio-v*-windows.zip`），解压到固定目录后执行 `bash ./install.sh`（macOS）或 `powershell -ExecutionPolicy Bypass -File .\install.ps1`（Windows）。

常用安装参数（完整清单见 [INSTALL.md](https://github.com/LiWithDream/agy-studio/blob/main/INSTALL.md)）：

- `--plan` / `-Plan`：写入前先预览所有受管路径。
- `--with-rules` / `-WithRules`：同时启用可选的 `maga-fast-io` 规则插件。
- `--no-auto-relaunch` / `-NoAutoRelaunch`：仅在手动携带 `--remote-debugging-port=0` 或通过 Windows 开始菜单快捷方式 **Antigravity (AGY Studio)** 启动时挂载。

安装完成后在安装目录运行体检：

```bash
node studio/cli.mjs doctor
```

确认输出包含 `ok: true`、`daemonPointsToStudio: true` 且 `studioBundle.jsInjected: true`。

## 3. 五分钟上手导览

1. **桌面工作台**：在统一侧栏与 Projects 总览页管理多个仓库与会话，实时查看 5 小时/周剩余额度、上下文占比、Prompt Cache 命中率与 `tok/s`，并在 **设置 → 语言与外观 → 外观工坊** 定制壁纸、通透质感与强调色。详见 [桌面工作台](/zh/cockpit/overview-and-dock)。
2. **多分支并行**：在对话顶部项目与分支条切换或新建独立 Git worktree，让并行任务互不干扰、`main` 始终干净。合入前点开顶栏 worktree 菜单，自动核对真实退出码、测试完整度与同仓冲突。详见 [Worktree 与仓库治理](/zh/projects/worktrees-and-governance) 与 [合入前核验](/zh/workflows/verify-and-land)。
3. **自治与进化**：在底栏切换 `Solo`、`Guarded` 或 `Fleet` 自治档位，让长任务断线自动续跑并在缓存过期前趁热压缩；关键节点可拉起 **Claude Opus 5.5 (High)** 或本地 **Codex CLI** 交叉复核，跑过的经验用 `Learn` 提炼回项目规则。详见 [自治模式与跨模型复核](/zh/workflows/autonomy-and-gates)、[并行子代理](/zh/workflows/parallel-subagents) 与 [长期记忆与 Learn](/zh/workflows/lineage-and-learn)。
4. **远程接管**：在设置中开启远程控制，用 Web PWA 或原生 Android 客户端随时审批命令、查看 diff 与原生渲染的数学公式、上传文件并继续推进长任务；外网访问可搭配 Tailscale 或 Cloudflare Access。详见 [远程接管](/zh/remote/remote-control)。

## 4. 临时开关、更新与卸载

- **临时开关**（切回原版或重新启用，保留配置与数据）：

```bash
npm run studio:off
npm run studio:on
```

- **更新**：打开桌面端 **AGY Studio Settings** 手动检查更新，或重新运行上面的安装命令。
- **回滚**（移除注入脚本与受管插件，保留个人偏好设置）：

```bash
node studio/cli.mjs rollback
```

- **卸载**（保留 Antigravity 对话记录、`~/.gemini/AGENTS.md` 与原版设置）：

```bash
# macOS
bash ./uninstall.sh
```

```powershell
# Windows PowerShell
.\uninstall.ps1
```

## 5. 运行机制与平台现状

AGY Studio 通过本机后台进程、启动后注入脚本和独立插件运行，不改动 Antigravity 官方安装包，支持随官方版本照常更新。

- **macOS**：在 Antigravity `2.39.0` 上日常实测（兼容 `2.33–2.39`）。
- **Windows 10/11**：自动化 CI 全绿，尚未在实机上长期运行。
