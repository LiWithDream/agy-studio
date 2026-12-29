<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/icons/hero-emblem-dark.png">
    <img src="./docs/images/icons/hero-emblem.png" width="44" align="absmiddle" alt="AGY Studio">
  </picture>
  &nbsp;AGY Studio
</h1>

<p align="center">把 Antigravity 变成真正可控的工程工作台（macOS / Windows）。</p>

<p align="center">
  <a href="#快速开始"><strong>立即安装 ↓</strong></a> &nbsp;·&nbsp;
  <a href="./README.md">English</a> &nbsp;·&nbsp;
  <strong>简体中文</strong> &nbsp;·&nbsp;
  <a href="./INSTALL.md">安装指南</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/zh/v3-01-hero-compare-dark.webp">
    <img src="./docs/images/zh/v3-01-hero-compare.webp" width="100%" alt="原版 Antigravity 与 AGY Studio 3.0 实机对比：从左向右展开完整工作台与 Overview">
  </picture>
  <br>
  <sub>同一实机工作区对比：左侧为 AGY Studio 3.0 完整工作台与 Overview，右侧为原版 Antigravity</sub>
</p>

**让 AI 帮你一键安装**——把下面这句直接发给 Antigravity 或任意本地 Coding Agent：

```text
阅读 https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md 并按步骤为我安装或更新 AGY Studio。
```

<p align="center">
  <sub>零侵入，不改动官方安装包 · <code>npm run studio:off</code> 一键切回原版 · 支持 macOS 与 Windows 10/11</sub>
</p>

<br>

**AGY Studio** 是一套面向 Antigravity 的零侵入桌面增强与工程流程套件。它由表及里补齐了多项目组织、对话降噪、并行开发、长程防漂移与交付验收上的关键环节——从每天顺手写代码，到大型项目跨小时乃至过夜自主推进，整条链路都有章可循。**v3.0** 是这一代桌面工作台的完整收口版本，稳定可用并保持兼容性维护；抽离闭源宿主的下一代通用编排探索已在独立项目 **Apsis** 中继续推进。

| 层次 | 解决什么问题 | 核心体验 |
| :--- | :--- | :--- |
| **[一、顺手的日常工作台](#一顺手的日常工作台)** | 关键状态藏得太深、长对话太吵、多项目跨端难管理 | 一体化底栏、Overview 与状态侧边栏、对话分层降噪、跨设备项目指挥台、外观工坊 |
| **[二、工程流程控制](#二工程流程控制)** | 多分支互相踩踏、长任务中途失忆、结果难核验 | Worktree 隔离与分层并发、中断恢复与编译态记忆、合入硬核验与独立审查、项目规范沉淀 |
| **[三、能力外延](#三能力外延)** | 任务需要走出编辑器、离开工位或横跨多台设备 | 受控浏览器与桌面自动化、移动端远程接管、跨设备私有云中枢 |

## 一、顺手的日常工作台

从最常用的底栏模型与状态掌控起步，层层递进到对话降噪、多项目跨端汇总，再到按自己口味定制外观。

### 1. 一眼掌控状态：一体化底栏、右侧 Overview 与状态侧边栏

把高频使用的模型控制、上下文额度与任务进度放到抬眼可见的位置，不用反复翻子菜单或切标签确认。

- **一体化底栏**：模型胶囊收拢 Orchestrator 开关、思考强度滑块与流场动效，支持为项目与独立会话分别设默认模型并在创建后锁定防跑偏。同屏直出上下文占比、5 小时/周额度、缓存命中率、生成速度与首字延迟（配了本地 Codex CLI 会顺带汇总订阅额度）；需要操作时按需弹出状态胶囊（中断恢复、建议压缩/交接、测试已过待审或审查进行中），平时零占位。
- **右侧 Overview 面板**：顶部四格快捷栏（`⚓ 锚点 | 📖 记忆 | >_ 终端 | ↓ 导出`）直达会话边界管理、项目文档编辑与 Markdown 导出；下方呈现工作环境、上下文明细与自动归并子代理及本地工具的真实用量。
- **状态侧边栏**：用 5 态运行图标（主代理轨道、子代理机器人、后台终端、定时等待、后台驻留）与 3 态待审图标直观标出每条对话和任务的实时进展；常驻当前终端的最近活动，大任务拆出的子会话以主从任务树就地展开与收纳。

<p align="center">
  <img src="./docs/images/zh/v3-04-footer-overview.webp" width="100%" alt="一体化底栏、右侧 Overview 四格快捷栏与状态侧边栏">
  <br>
  <sub>右侧 Overview 四格快捷栏（锚点边界 / 项目记忆）、底栏配额浮层与左侧 5 态实时任务图标</sub>
</p>

### 2. 信息降噪整理：对话主视图分层收放

长任务跑起来后，工具日志和中间汇报容易淹没正文。AGY Studio 让视线始终留在当下：

- **阶段条与过程自动收放**：独立标出 Orchestrator 的规划与执行阶段，干活时聚焦当前阶段，已完成的前序过程自动折叠。
- **计划预览与中文摘要**：点击阶段条即可展开完整交接计划；配好 Gemini API Key 后，中文界面下自动生成精简中文摘要，并可一键切回原文核对。
- **正文与证据分离**：回复末尾的 `### 凭据` / `### Evidence` 自动收口成一行展开条；搭配长代码块折叠、置顶步骤条与原地编辑重发，翻看长对话更清爽。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/zh/v3-03-reading-denoise-dark.webp">
    <img src="./docs/images/zh/v3-03-reading-denoise.webp" width="100%" alt="对话主视图降噪：阶段条、中文计划摘要与凭据自动折叠">
  </picture>
  <br>
  <sub>阶段动态聚焦、精简中文 / 原文交接计划抽屉与回复末尾凭据自动收口（支持浅/深主题）</sub>
</p>

### 3. 多项目与跨端汇总：Projects 跨设备指挥台

同时推进多个仓库、两三台设备时，避免漏掉阻塞在远端的审批或汇报。

- **按终端筛选**：侧栏顶栏支持本机 / 远端 / 云端一键切换，其他设备有待处理审批时自动亮起提醒。
- **Projects 跨设备指挥台**：一页汇总所有在线设备的「等你拍板」审批通知与「有新汇报」动态、各终端活跃项目与 token 用量、远端分支更新与 GitHub PR 状态（`2 PR` / `↓ 1`），以及 14 天例行自动化巡检点阵；点进项目即可直接维护规范与记忆文档。

<p align="center">
  <img src="./docs/images/zh/v3-02-projects-sidebar.png" width="100%" alt="Projects 跨设备指挥台与多态状态侧边栏">
  <br>
  <sub>顶部跨端待拍板 / 新汇报通知条、本机与远端项目卡片、PR 徽章与 14 天例行自动化点阵</sub>
</p>

### 4. 按自己的口味调界面：外观工坊与 7 分类设置

提供真毛玻璃通透质感、10 套内置壁纸（支持拖入或粘贴本地图片）、7 套强调色、圆角尺度，以及完整简体中文界面与中文字号比例调节。全部选项统一收进扁平化的 **7 分类设置面板**，原生设置页分栏展示，侧边栏则以推拉抽屉随手呼出。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/zh/v3-05-appearance-settings-dark.webp">
    <img src="./docs/images/zh/v3-05-appearance-settings.webp" width="100%" alt="外观工坊与 7 分类设置抽屉">
  </picture>
  <br>
  <sub>7 分类设置抽屉与桌面壁纸工坊实时切换预览（浅/深双主题分别匹配对应光影壁纸）</sub>
</p>

## 二、工程流程控制

做大型项目的并行开发、跨小时重构或过夜跑实验时，靠人盯对话很难既跑得快又守得住底线。AGY Studio 围绕四个真实工程痛点搭了一套闭环——核心流程全部基于 Antigravity 原生能力开箱即用：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/zh/v3-workflow-pipeline-dark.png">
    <img src="./docs/images/zh/v3-workflow-pipeline.png" width="100%" alt="AGY Studio 四步工程闭环：并行不踩踏 → 长程不失忆 → 交付不盲信 → 经验能留下来">
  </picture>
  <br>
  <sub>一次完整交付，顺手留下下一轮可直接复用的工程纪律与边界记忆</sub>
</p>

### 1. 并行不踩踏：工作树隔离与分层并发

**要解决的问题**：同时推进几条需求，改动不能在同一目录里互相打架，调研和报错日志也不能把主对话塞满。

- **一会话一 Git Worktree**：每场开发会话自动分配独立 sibling worktree，多分支并行互不干扰，主干始终干净。仓库支持三级保护（观察 / 保护主分支 / 仅工作树），配合灾难级命令拦截与 `.agents/locks.json` 确定性文件锁。
- **后台三角色子代理（`maga-fleet`）**：`scout`（只读深查与机械取证）、`worker`（互斥文件切片并行写代码）、`runner`（构建、测试与环境排错循环），把长输出留在子代理里消化。
- **大任务父子会话树**：长周期子线可拆为父子会话树各自推进，需要时一键把进展汇总回主对话。
- **可选扩展 · 本地 Codex 执行槽（`maga-codex`）**：配置本地 OpenAI Codex CLI（官方 OAuth 或 API Key / 中转）后，可启用隔离 worktree 编码（`codex_exec` / `codex_resume`，带跨进程写锁与 `owned_files` 越界审计）。

<p align="center">
  <img src="./docs/images/zh/v3-06-parallel-worktree.webp" width="100%" alt="顶栏 Worktree 切换与项目空间远端同步">
  <br>
  <sub>顶栏 Worktree 切换菜单与项目空间（工作环境 / 远端与 PR / 项目用量 / 规范与记忆）</sub>
</p>

### 2. 长程不失忆：中断恢复与编译态记忆

**要解决的问题**：长任务最怕中途意外停住，以及上下文压缩几轮后把前面定好的禁令和死路忘得一干二净。

- **中断时**：检测到任务异常中断，底栏按需弹出 `▶ 继续任务` 胶囊，一键从断点续接。
- **临近阈值时**：仅在自然回合结束（长等待前或汇报完毕后）自动触发 `/compact`，绝不在执行中途打断。
- **压缩完成后**：`maga-anchors` 自动把已确认的成对允许/禁止边界、验证过的死路与锁定指标以三段式编译态注入下一阶段（正常轮次零额外消耗）；多轮压缩后主动提供无损跨对话交接，同时内置 SQLite 全文索引供随时检索历史决策。

### 3. 交付不盲信：硬核验着陆与独立审查

**要解决的问题**：不能只凭模型一句「已测试通过」就合入主干；重要改动需要本机真实证据和作者之外的第二视角。

- **合入前三道硬核验**：解锁合入主干前，顶栏自动核对三件事——直读本机命令日志确认真实退出码、扫描 diff 防止误删测试或偷加 `skip`、检查同仓其他活跃 worktree 提前标出重叠文件。支持一键复制结构化 PR 摘要与批量清理孤立 worktree。
- **多检查点独立审查**：在方案、风险改动与任务结束三个检查点按需触发后台只读审查，可选宿主内 `Opus High`、本地 `Codex` 或按方案与代码自动分配；配了本地 Codex CLI 后，测试跑通即可一键发起不占主对话上下文的后台只读 `codex_review`（按 `P0/P1/P2` 列出问题，点一下就能派修）。

<p align="center">
  <img src="./docs/images/zh/v3-07-review-verify-land.webp" width="100%" alt="跨模型审查浮层与合入前三道硬核验">
  <br>
  <sub>后台跨模型审查入口与顶栏 Worktree 合入前硬核验菜单</sub>
</p>

### 4. 经验能留下来：三层项目规范与按需规则

**要解决的问题**：踩过的坑不能只留在单次聊天记录里，也不能全塞进系统提示词撑爆上下文。

- **三层纯 Markdown 规范**：`AGENTS.md`（项目总纲）→ `.agents/rules/`（按路径按需触发）→ `.agents/memory/`（长期经验），跨 sibling worktree 实时共享。
- **一键晋升与防误删**：会话锚点可在右侧面板一键晋升为项目或全局规则；带 `Why-Pin` 来由的条款防误删，改全局规则须明确确认。
- **渐进式披露架构**：9 个自包含托管插件采用「极简常驻规则 + 按需加载手册」分层设计，守住工程底线的同时压低常驻上下文开销。

<details>
<summary><strong>展开查看：9 个自包含托管插件一览</strong></summary>

| 插件 | 核心职责 |
| :--- | :--- |
| `maga-fast-io` | 默认开启的通用行为准则、精简决策简报与 `### 凭据` 交付规范 |
| `maga-git-workflow` | 分级分支保护、并行 Git worktree 治理与灾难命令护栏 |
| `maga-fleet` | 后台三角色并行子代理（`scout` / `worker` / `runner`）与父子会话管理 |
| `maga-anchors` | 原子边界锚点、工作区历史全文检索、编译态压缩恢复与 `Why-Pin`/锁保护 |
| `maga-auto-compact` | 仅在自然回合结束触发的趁热自动压缩 |
| `maga-opus-gate` | 跨模型审查路由与门禁控制 |
| `maga-codex` | 可选：本地 Codex CLI 隔离编码（`codex_exec`）与后台只读审查（`codex_review`） |
| `maga-browser` | 可选：双模受控浏览器引擎（托管无头槽位 + 个人 Chrome 标签组接管） |
| `maga-computer-use` | 可选：窗口级受控桌面 GUI 自动化 |

</details>

## 三、能力外延

当任务需要走出编辑器、离开工位，或横跨多台电脑协作时，AGY Studio 提供三块可选扩展：

### 1. 受控浏览器与桌面自动化

通过统一的本地自动化代理（Automation Broker），让 Agent 在明确护栏下操作网页（`maga-browser`：轻量无头隔离槽位 + 需登录态时静默接管个人 Chrome 独立 `AGY` 标签组）与原生桌面窗口（`maga-computer-use`）：

| 风险级别 | 典型操作 | 护栏策略 |
| :--- | :--- | :--- |
| **绿 · 只读观察** | 页面读取、DOM 观察、窗口探测 | 自动放行，零打扰 |
| **黄 · 交互写入** | 表单提交、外发消息、发布/删除 | 按影响分级授权，桌面与手机均可批复 |
| **红 · 高敏红线** | 密码框、验证码/2FA、支付页、系统安全弹窗 | 强制拦截，支持桌面与手机一键全局急停 |

### 2. 移动端远程接管

长任务跑着，人不必拴在工位前。通过 **Web PWA** 或 **Android 轻量客户端**（支持后台保活与推送），拿手机就能随时审批命令、发追问、传文件、看代码 diff 和原生渲染的数学公式，异常时也能远程叫停自动化任务。搭配 Tailscale 或 Cloudflare Access 即可在外网安全接入。

<p align="center">
  <img src="./docs/images/zh/v3-08-remote-mobile.png" width="100%" alt="移动端远程接管：实时审批、数学公式渲染与代码 Diff">
  <br>
  <sub>Web PWA / Android 远程接管：实时工具审批、原生 MathML 公式与代码 Diff</sub>
</p>

### 3. 跨设备私有云 Hub

```text
设备 A（办公室 Mac） ⇄  零依赖自托管私有 Hub（npm run hub）  ⇄  设备 B（家里 Windows）
```

走 Tailscale 或私有内网即可把多台机器串起来：跨设备同步脱敏会话历史、用乐观锁接力会话锚点、共享跨平台测试验证账本，并按需提供无 Docker 的只读代码图查询。

## 快速开始

**环境要求**：macOS 或 Windows 10/11（暂不支持 Linux）、Node.js 22+、Antigravity。

**命令行一键安装**：

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

**常用管理命令**（完整校验、排障与离线包安装见 [INSTALL.md](./INSTALL.md)）：

| 操作 | 命令 |
| :--- | :--- |
| 开启简体中文界面（默认关闭，也可在设置中切换） | `node studio/cli.mjs config set i18n true` |
| 自检安装状态与守护进程连接 | `node studio/cli.mjs doctor` |
| 临时切回原版 Antigravity | `npm run studio:off` |
| 重新启用 AGY Studio | `npm run studio:on` |

<details>
<summary><strong>随时可逆卸载</strong></summary>

- **macOS**：`bash ~/.local/share/agy-studio/uninstall.sh`（加 `--purge` 一并清除个人配置与缓存）
- **Windows PowerShell**：`powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\agy-studio\uninstall.ps1"`（加 `-Purge` 一并清除个人配置与缓存）

</details>

> [!NOTE]
> **零侵入架构与平台验证**：AGY Studio 通过本机后台守护进程、启动后运行时注入脚本与自包含托管插件工作，**不修改 Antigravity 官方安装包或宿主核心配置**，官方版本照常升级。当前已对照 Antigravity `2.41.1`（兼容 `2.33–2.41`）完成验证，支持 macOS 与 Windows 10/11 日常运行。

---

## 写在 v3.0 收口

AGY Studio 一路走来，倾注了很多真实开发场景里的打磨——从最初顺手修几个用着别扭的界面，一点点长成涵盖桌面工作台、多分支并行、长程防漂移记忆、独立审查着陆、自动化和远程接管的完整套件。走到 **v3.0**，它在 Antigravity 上该做的事情已经做得足够完整，适合在这里画上一个干净的句号。

也正因为把它磨透了，我们更清楚这套工程编排、成果驱动验收与跨模型协同的能力，不该被锁死在单一闭源宿主里。接下来，这些核心实践已经抽离出来，在独立的新项目 **Apsis** 中面向更通用的多代理与多订阅环境继续生长。

感谢一路使用、挑刺和给建议的朋友。如果 AGY Studio 曾让你的开发日子顺手过一点，欢迎留个 Star，我们在下一段路再见。

<p align="center">
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/icons/hero-emblem-dark.png">
    <img src="./docs/images/icons/hero-emblem.png" width="32" alt="AGY Studio">
  </picture>
</p>
