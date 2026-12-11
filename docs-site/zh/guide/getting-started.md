# 安装、10 分钟上手与卸载

环境要求：**macOS**（Apple Silicon / Intel）或 **Windows 10/11**（x64 / ARM64）、**Node.js ≥ 22**、**Google Antigravity Desktop 2.0**（`2.33–2.39` 基线；macOS `2.39.0` 实测通过）。暂不支持 Linux。

## 1. 安装与更新

### 方式一：交给 Agent 按清单自动安装

把下面这句话直接发给 Antigravity 或 Claude Code，它会先检查本机环境并按安全边界完成部署（安装期间不会强杀当前窗口）：

```text
阅读 https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md 并按步骤为我安装或更新 AGY Studio。
```

### 方式二：终端安装或离线压缩包

在系统终端执行对应平台脚本：

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows 10/11 PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

如果网络或代理受限，可从 [GitHub Releases](https://github.com/LiWithDream/agy-studio/releases) 下载对应系统的预构建包（`agy-studio-v*-macos.tar.gz` 或 `agy-studio-v*-windows.zip`），解压到固定目录后运行 `bash ./install.sh`（macOS）或 `powershell -ExecutionPolicy Bypass -File .\install.ps1`（Windows）。

常用安装参数（完整清单见 [INSTALL.md](https://github.com/LiWithDream/agy-studio/blob/main/INSTALL.md)）：
- `--plan` / `-Plan`：先零写入预览全部受管路径与未改动文件清单。
- `--with-rules` / `-WithRules`：同时开启可选的工作流规则插件 `maga-fast-io`。
- `--no-auto-relaunch` / `-NoAutoRelaunch`：禁止冷启动自动重拉客户端，仅在手动带 CDP 端口或通过 Windows 开始菜单快捷方式 **Antigravity (AGY Studio)** 启动时挂载。

安装完成后在安装目录执行体检：

```bash
node studio/cli.mjs doctor
```

确认输出中 `ok: true`、`daemonPointsToStudio: true` 且 `studioBundle.jsInjected: true`。

---

## 2. 10 分钟核心工作流

1. **看懂三池额度、缓存与外观工坊**：在右侧 Overview 面板确认当前会话的 Prompt Cache 命中率，对比 **Gemini**、**Claude** 及可选 **Codex** 额度条上的时间窗刻度线；随时在 **设置 → 语言与外观 → 外观工坊** 切换壁纸、背景柔焦、圆角比例与强调色。
2. **用 Worktree 隔离开发**：在对话顶部的项目与分支条（`#agy-conv-project-bar`）选择或新建独立 Git Worktree，避免并行任务改串分支。
3. **顶栏核验再合入**：任务停稳后点开顶部 Worktree 菜单（`#agy-wt-menu`），检查实跑命令退出码回执与跨 Worktree 文件碰撞预警，确认无误再合并回 `main`。
4. **跨压缩保留锚点与长会话接力**：`maga-anchors` 通过 `anchor_record` 记录经轨迹校验的否决、死胡同与关键指标，在压缩后自动限额重锚，并可通过输入框旁的 **自治胶囊** 携带验证后的工作记忆平滑接力至新窗口。

---

## 3. 更新、暂停、回滚与卸载

- **应用内更新**：打开桌面端 **AGY Studio Settings** 抽屉点击检查更新（仅手动触发，不在后台静默下载覆盖）。
- **临时暂停 / 恢复注入**（保留配置与插件）：
  ```bash
  npm run studio:off
  npm run studio:on
  ```
- **仅撤销注入与受管插件**（保留个人偏好文件）：
  ```bash
  node studio/cli.mjs rollback
  ```
- **完整卸载**（保留所有聊天记录、`~/.gemini/AGENTS.md` 与宿主配置）：
  ```bash
  # macOS
  bash ./uninstall.sh
  ```
  ```powershell
  # Windows
  .\uninstall.ps1
  ```
