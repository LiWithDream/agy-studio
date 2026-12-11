<p align="center"><img src="./docs/images/icons/hero-emblem.png" width="96" alt="AGY Studio"></p>

<h1 align="center">AGY Studio</h1>

<p align="center">Google Antigravity Desktop 增强工作台（macOS / Windows）。</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="https://liwithdream.github.io/agy-studio/zh/">文档站</a> ·
  <a href="./INSTALL.md">安装说明</a>
</p>

---

Gemini 4 模型本身很强，但官方的 Antigravity 客户端和工程配套明显跟不上。习惯了 Claude Code 或 Codex 之后再切过来，落差非常直接。

AGY Studio 重新设计了 Antigravity 的桌面体验与工程工作流，四个核心亮点：

- **[桌面工作台](#桌面工作台)** — 几十个仓库和对话井井有条，剩余额度、上下文、缓存与生成速度一眼看清，还能按自己的想法自由定制整套界面。
- **[多分支并行](#多分支并行)** — 同时开多个会话改同一个仓库，各自在独立 worktree 里推进，合入前自动按真实日志完成核验与冲突检查。
- **[自治与进化](#自治与进化)** — 长任务断线自动续跑，在缓存过期前自动压缩并保留上下文约束，关键节点拉起 Opus 或 Codex 交叉复核，跑过的经验还能沉淀回项目规则。
- **[远程接管](#远程接管)** — 离开电脑工作流也不中断，用手机或平板随时审批命令、看 diff 与公式、发消息继续推进任务。

![原版与 AGY Studio 对比](./docs/images/zh/compare-vanilla-vs-studio-v2.webp)

## 桌面工作台

AGY Studio 重新设计了整个主界面：多仓库切换、额度与运行状态、模型菜单和自定义外观自然融在一起，日常重度使用非常顺手。

### 多项目统一管理

不管手上同时挂着几个仓库、几十场对话，全部按项目归类进统一侧栏与总览页。顶栏随时标出当前项目、分支和会话，在多个项目间切换很轻松。

![Projects 总览](./docs/images/zh/projects-hub-v2.png)

### 额度与运行状态

5 小时与周剩余额度直接常驻主视图和额度浮窗；当前上下文占比、Prompt Cache 命中率、累计输出、压缩次数、生成速度 `tok/s` 与首字延迟（TTFT）全部实时可见。

### 精简菜单与快捷操作

模型菜单直接集成 Orchestrator 开关与思考强度滑块，可以隐藏用不到的模型，并按模型家族记住思考档位。

![精简后的模型菜单](./docs/images/zh/demo-model-menu-v2.webp)

对话界面也做了几处改进：步骤计划条固定在输入框上方；正在执行的工具调用和超长代码块自动折叠；发出去的消息支持原地编辑重发。

### 自由定制界面

内置外观工坊，按自己的想法配置整套视觉：内置多套壁纸，也支持直接拖入、粘贴或上传自己的图片，搭配通透质感、多套强调色和圆角方案，随时一键还原。界面同时提供完整中文化，中英文字号也能分开微调。

![外观工坊实时定制](./docs/images/zh/demo-appearance-v2.webp)

更多见文档站：[界面与底栏](https://liwithdream.github.io/agy-studio/zh/cockpit/overview-and-dock)

## 多分支并行

AGY Studio 让你同时推进多个分支，并把合入前的核验自动完成。

### 一场对话一个 worktree

每开一场对话自动分配独立的 Git worktree，多个任务同时改同一个仓库也互不干扰，`main` 始终保持干净。每个仓库可单独配置保护策略：只观察、保护主干，或强制所有改动走 worktree。

![每场对话一个 worktree](./docs/images/zh/demo-git-worktree-v2.webp)

### 合入前自动核验

合入 `main` 之前，顶栏自动完成三项核验才会解锁合入按钮：

1. **真实退出码核对**：直接读取本机命令执行日志，核对真实退出状态。
2. **测试完整度检查**：检查本次改动是否删掉了已有测试，或新增了 `skip`。
3. **并行冲突扫描**：扫描同仓库其他活跃 worktree，提前标出可能冲突的文件。

![合入前核对](./docs/images/zh/demo-verify-land-v2.webp)

需要提 PR 时可以一键复制整理好的 Markdown 变更摘要；总览页也支持按仓库一键清理陈旧会话和已合入的孤立 worktree。

更多见文档站：[核对与合入](https://liwithdream.github.io/agy-studio/zh/workflows/verify-and-land) · [Worktree 与仓库治理](https://liwithdream.github.io/agy-studio/zh/projects/worktrees-and-governance)

## 自治与进化

跑复杂重构或过夜任务时，AGY Studio 负责把长会话稳住，把跨模型复核接进来，并让项目越用越懂你的规矩。

### 长任务稳定续跑

- **断线自动续跑**：流式生成中断或超时后，自动识别未完成状态并静默接续。
- **趁热自动压缩**：上下文接近高水位或进入长等待时，在 Prompt Cache 过期前提前压缩。
- **长期记忆保留**：对话中定下的约束、试错结论和关键指标，多次压缩后依然保留，不用每次重头交代。

### 跨模型复核与自治档位

方案定稿、高风险改动或发版前，随时拉起 **Claude Opus 5.5 (High)** 或本地 **Codex CLI** 做交叉复核；接入本地 Codex CLI 后，它的剩余额度也会同步显示在主界面里。

底栏一键切换三档自治模式：

- `Solo`：只保留基本提示，适合自由探索和写文档。
- `Guarded`（默认）：日常开发模式，关键节点只提醒、不打断。
- `Fleet`：面向多仓无人值守，自动压缩并在任务结束时自动核验。

![自治档位胶囊](./docs/images/zh/demo-autonomy-capsule-v2.webp)

### 子代理分工与经验沉淀

复杂任务可以拆给 `scout`（调研）、`worker`（编码）、`runner`（测试循环）和 `verifier`（独立核验）并行推进，搜索和报错输出留在子代理里，不挤占主对话上下文，底栏实时查看各自进度。

平时积累下来的修法和约束，可以通过 `Learn` 跨会话提炼回项目规则。

更多见文档站：[并行子代理](https://liwithdream.github.io/agy-studio/zh/workflows/parallel-subagents) · [谱系继承与 Learn](https://liwithdream.github.io/agy-studio/zh/workflows/lineage-and-learn)

## 远程接管

任务在工位跑着，人可以放心离开电脑。通过手机或平板就能随时审批命令、发消息调整方向、上传文件、查看代码 diff 和提交记录；对话里的数学公式支持原生渲染，看实验结果直观得多。

![手机上的远程接管](./docs/images/zh/demo-remote-phone-v2.png)

提供两个客户端：

- **Web PWA**：桌面和平板宽屏下是三栏远程工作台，手机自动适配。
- **原生 Android 客户端**：支持后台保活和消息推送。

在设置中开启后，搭配 Tailscale 或 Cloudflare Access 即可在外网访问。

更多见文档站：[远程控制](https://liwithdream.github.io/agy-studio/zh/remote/remote-control)

## 快速开始

环境要求：macOS 或 Windows 10/11（暂不支持 Linux）、Node.js 22+、Google Antigravity Desktop 2.0。

**让 AI 帮你装（推荐）**：把下面这句话发给 Antigravity 或 Claude Code：

```text
阅读 https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md 并按步骤为我安装或更新 AGY Studio。
```

**手动安装**：

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

临时开关与卸载：

```bash
npm run studio:off   # 临时切回原版
npm run studio:on    # 重新启用
```

卸载在 macOS 运行 `bash ./uninstall.sh`，Windows 运行 `.\uninstall.ps1`。完整步骤见 [INSTALL.md](./INSTALL.md)。

**运行机制与平台现状**：AGY Studio 通过本机后台进程、启动后注入脚本和独立插件运行，不改动 Antigravity 官方安装包，支持随官方版本照常更新。macOS 在 Antigravity `2.39.0` 上日常实测（兼容 `2.33–2.39`）；Windows 目前自动化 CI 全绿，尚未在实机上长期运行。

---

觉得有用的话欢迎点个 Star，遇到问题或建议直接开 Issue。
