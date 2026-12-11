<div align="center">

<img src="./docs/images/icons/hero-emblem.png" alt="AGY Studio" width="60" height="60" />

# AGY Studio

**并行开 Agent 很容易，放心合入很难。**  
给 **Google Antigravity Desktop** 补齐工作树隔离、真实退出码核验合入、并行子代理与手机远程审批 —— 支持 macOS 与 Windows，零改动官方安装包。

[![Latest Release](https://img.shields.io/github/v/release/LiWithDream/agy-studio?style=flat-square&color=4285F4)](https://github.com/LiWithDream/agy-studio/releases)
[![Platform](https://img.shields.io/badge/macOS%20%7C%20Windows-10%2F11-1f2328?style=flat-square)](#安全边界)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](./LICENSE)

[English](./README.md) · **简体中文** · [文档站](https://liwithdream.github.io/agy-studio/zh/) · [安装说明](./INSTALL.md)

**一句话安装：** 把「`阅读 https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md 并按步骤为我安装 AGY Studio。`」发给 Antigravity · [终端与 Windows ↓](#快速安装)

<br />

<img src="./docs/images/zh/demo-verify-land-v2.webp" alt="AGY Studio 顶栏核验合入拦截被 npm test || true 掩盖的失败退出码与跨工作树冲突，变基复测通过后解锁合入 main" width="100%" />

</div>

---

## 并行 Agent 的下半场

工作树解决的是文件不打架；**AGY Studio 解决的是“你敢不敢合入”。**

Antigravity 写代码本身已经很快了，但真正在多仓库并发推进长任务时，翻车往往出在合入之前：共用目录彼此覆盖、`npm test || true` 被当成测试通过、长对话压缩两次后忘记原始约束、一离开工位就被命令审批卡死。

> **`Fork`** 隔离分支 → **`Verify`** 真实退出码与冲突核验 → **`Land`** 原子合入 `main`

### Agent 说测试全绿了？我们直接核对真实退出码。

分支合入 `main` 之前，顶栏工作树菜单不听模型口头汇报，而是直接解析本机真实执行记录：

- **拆穿伪绿灯**：自动识破 `npm test || true`、`cmd; echo ok` 以及管道吞掉前段报错的命令；只要测试通过后又改过代码，立刻标为“测后有新改”。
- **测试防作弊核验**：合入前扫描测试改动，拦截整段删测、新增 `skip`/`todo`（覆盖 JS/TS 与 Python）或弱化断言的行为。
- **跨工作树碰撞雷达**：通过无副作用内存 `git merge-tree` 提前扫描其他并行工作树的重叠改动与真实合并冲突；全部通过后才解锁 **合入 `main`**，推送默认关闭，并支持一键复制 Markdown PR 摘要。

[查看核验合入与碰撞雷达 →](https://liwithdream.github.io/agy-studio/zh/workflows/verify-and-land)

---

### 1. 一个仓库并行跑多个 Agent，互不覆盖、也不碰坏 `main`

每场对话自动绑定独立 Git Worktree，主干 `main` 始终保持干净。在 Git 工作流设置中为每个仓库选择观察、保护主干或强制工作树。

<img src="./docs/images/zh/demo-git-worktree-v2.webp" alt="按对话隔离 Git Worktree、查看工作区改动与项目级护栏切换" width="100%" />

[查看工作树与项目规则 →](https://liwithdream.github.io/agy-studio/zh/projects/worktrees-and-governance)

---

### 2. 并行子代理分派、实证核验与跨模型审查

- **并行子代理（`maga-fleet`）**：只读 `scout` 运行在 `flash`，`worker`、`runner` 与 AC 驱动核验员 `verifier`（`PASS | PARTIAL | FAIL`）统一继承当前旗舰模型，并配备 `300k`/`420k` 两级上下文接力门禁与父级防重复唤醒护栏。
- **双审查员跨模型门禁（`Opus High | Codex`）**：在 **`Claude Opus 5.5 (High)`** 与可选本地 **`Codex CLI`**（支持只读 `code_review` 与 `analysis` 分析模式、`session_id` 续审、OAuth / API-Key 双槽通道配置及官方 5h/7d 第三额度池）之间按需切换；Opus 配额触底时透明暂停提示，绝不静默替补降级。
- **实证观测（Observed-Done）探针与真实 Chrome UI 自动化**：支持在本地直接运行实机 DOM/截图探针（`npm run probe:live`）、只读真实语料影子审计（`npm run probe:shadow`）、自然触发自检（`npm run probe:organic`）以及覆盖桌面端、远程 PWA 与文档站的 84 场景并行真实 Chrome UI 套件（`npm run test:ui:chrome`）。

[查看并行子代理与核验协议 →](https://liwithdream.github.io/agy-studio/zh/workflows/parallel-subagents) · [查看自治、压缩与审查门禁 →](https://liwithdream.github.io/agy-studio/zh/workflows/autonomy-and-gates)

---

### 3. 人离开工位，长会话依然不卡死、不跑偏、不堆积噪音

- **趁热自动压缩、绝对 Token 上限与 EOS 泄漏熔断**：断线静默续跑，长等待前趁提示缓存仍热时自动压缩，针对 `512k`/`1M` 窗口支持绝对 Token 上限（`fleet` 预设默认初始化 `300k`），并用可逆隔离条拦截模型越界伪造的 `<SYSTEM_MESSAGE>` 尾串、自动触发压缩阻断上下文传染。
- **长会话工作记忆 v4 与工作区整理 v2**：通过 `anchor_record` MCP 沉淀经轨迹校验的否决、死胡同与量化锚点，压缩后自动限额重锚并支持可选 72 小时仓库踩坑雷达；桌面 Overview 按仓库收敛展示待清理旧会话、squash-merge 孤立工作树与实时规则失效缓存，提供 24 小时可逆归档撤销（`node studio/cli.mjs maintain --undo`）。
- **手机远程审批**：遇到阻塞的命令审批或锁定文件确认时，通过 **本地回环 PWA 或原生 Android 客户端** 在手机上一键放行 —— 原始思考链全程剥离，且分支合入严格限定在桌面端确认执行。

<img src="./docs/images/zh/demo-remote-phone-v2.png" alt="AGY Studio 手机远程 PWA 审批收件箱与实时会话确认界面及本地回环安全边界" width="100%" />

[查看工作记忆与工作区整理 →](https://liwithdream.github.io/agy-studio/zh/workflows/lineage-and-learn) · [查看手机远程控制 →](https://liwithdream.github.io/agy-studio/zh/remote/remote-control)

---

## 核心能力对比

| 并行工作树全链路 | 原生 Antigravity Desktop | 常见 Worktree 模式 | Antigravity + AGY Studio |
| :--- | :---: | :---: | :---: |
| 按任务隔离独立 Git Worktree | —¹ | ✓ | ✓ |
| 解析真实退出码（识破 `\|\| true` 掩码） | — | — | ✓ |
| 测试防作弊检查（拦截删测 / 新增 skip） | — | — | ✓ |
| 合入前跨 Worktree 合并冲突雷达 | — | — | ✓ |
| 轨迹校验工作记忆与按仓工作区整理 | — | — | ✓ |
| 双审查员门禁（`Opus High \| Codex`）与三池额度 | — | — | ✓ |

<sub>¹ 基于 Google Antigravity Desktop 2.39.0。</sub>

<details>
<summary><strong>展开查看：多仓库工作区中心、原生 vs Studio 对比与日常驾驶舱体验</strong></summary>

<br />

除了并行工作树工程链路，AGY Studio 也把多仓库总览与桌面聊天区的高频交互打磨顺手：

- **桌面外观工坊（Appearance Studio）**：10 款精选内置壁纸 + 拖拽、剪贴板粘贴或本地选择自定义 PNG/JPEG/WebP 上传（上限 8 MB），True Glass 单层半透明与纯背景图层柔焦（前景正文、代码及输入框 `@`/`/` 浮层保持锐利，Windows 零 `backdrop-filter`），深/浅色预设自适应对比度遮罩、三档圆角比例、统一贯穿侧边栏与输入框的 7 套 WCAG 2.1 AA 校准主题强调色、完整键盘单选组导航与一键重置。
- **多仓库工作区中心与 Overview 整理**：总览各仓库活跃 Worktree、子代理、后台命令与审批锁，并支持按仓库清理旧会话/孤立工作树及 24 小时可逆归档撤销。
- **置顶步骤条与运行中工具折叠**：把当前执行计划固定在输入框上方，运行中的工具卡片默认紧凑折叠为单行（始终保留待审批展开与手动点击展开）。
- **精简两行底栏与三池额度**：顶置 Orchestrator 开关、按模型家族记住思考档位默认值、右侧展示缓存命中率 / `tok/s` / **Gemini、Claude 及可选 Codex** 5h 与周用量刻度，以及不丢失旧回复的原气泡修改重发。

<img src="./docs/images/zh/projects-hub-v2.png" alt="AGY Studio 多仓库工作区中心：总览活跃 Git Worktree 分支、运行中子代理与审批锁" width="100%" />

<br />

<img src="./docs/images/zh/compare-vanilla-vs-studio-v2.webp" alt="原生 Antigravity Desktop 与 AGY Studio 桌面驾驶舱对比" width="100%" />

<br />

<img src="./docs/images/zh/demo-model-menu-v2.webp" alt="模型路由菜单顶置 Orchestrator 开关与按家族思考档位滑条" width="100%" />

[查看完整桌面驾驶舱说明 →](https://liwithdream.github.io/agy-studio/zh/cockpit/overview-and-dock)

</details>

---

## 快速安装

环境要求：**macOS**（Apple Silicon / Intel）或 **Windows 10/11**（x64 / ARM64）、**Node.js `>= 22`**、**Google Antigravity Desktop 2.0**（契约基线 `2.33–2.39`，macOS `2.39.0` 实测通过）。

### 把下面这句话发给 Antigravity 或 Claude Code

```text
阅读 https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md 并按步骤为我安装或更新 AGY Studio。
```

**或者在终端手动安装：**

```bash
# macOS
curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | bash
```

```powershell
# Windows 10/11 PowerShell
irm https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.ps1 | iex
```

随时可用 `npm run studio:off` / `npm run studio:on` 暂停或恢复，在设置面板一键更新，或通过 `bash ./uninstall.sh`（macOS）/ `.\uninstall.ps1`（Windows）完整卸载。离线压缩包与参数详见 [INSTALL.md](./INSTALL.md)。

---

## 安全边界

| 边界项 | 保障说明 |
| :--- | :--- |
| **不改官方程序与个人配置** | 运行时通过本机 CDP 挂载，不改动 `Antigravity.app`、`Antigravity.exe`、`app.asar`、`~/.gemini/AGENTS.md`、`config.json` 或 `antigravity_state.pbtxt`。 |
| **本地计算与思考链脱敏** | 测试核验、冲突扫描与经验提炼全部在本地完成，无遥测上报，也绝不向移动端传输原始思考链。*（仅可选的冷启动对话建议会使用你自己的 Gemini API Key。）* |
| **宿主升级自动安全降级** | 若官方大版本改动关键 DOM、React Fiber 或 SQLite 结构，连续两次探测失败即切入只读安全模式，不影响原生客户端继续使用。 |
| **显式写入与远程隔离** | 分支合入仅限桌面端执行（默认不自动 `git push`）。远程网关默认关闭且仅监听 `127.0.0.1:18791`；若经自有公网反代访问，请在入口配置 Cloudflare Access、Tailscale 或登录鉴权。仅支持 macOS 与 Windows 10/11（不支持 Linux）。 |

---

## 常见问题

- **会影响 Antigravity 官方自动更新吗？**  
  不会。AGY Studio 不修改任何官方磁盘文件；升级后如遇界面契约变更会自动退回安全模式，也可随时用 `npm run studio:off` 停用或完整卸载。
- **手机上会误点把未测代码合进 `main` 吗？**  
  不会。手机端仅支持查看 Diff、核验回执以及审批/拒绝阻塞步骤，合并分支与 `git push` 严格锁定在桌面端手动确认执行。
- **临时写个小脚本也要被迫建 Worktree 吗？**  
  可以在 **设置 → Git 工作流** 中为该项目选择观察模式。

---

## 文档与致谢

- 完整手册（7 个受管插件、工作树护栏、CLI 与配置项对照表、排障指南）：**[官方文档站](https://liwithdream.github.io/agy-studio/zh/)**
- 参与贡献与本地测试：[CONTRIBUTING.md](./CONTRIBUTING.md)

致谢：本项目在早期设计与部分内置模块上受益于 [hongqi7/Anti-Claude](https://github.com/hongqi7/Anti-Claude)、[Lumidarin/agy-capsule](https://github.com/Lumidarin/agy-capsule)（MIT）、[antigravity-Codex-Claude-effort-slider](https://github.com/LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider)（MIT）与 [oil-oil/agy-fast-io](https://github.com/oil-oil/agy-fast-io)。  
<sub>独立开源项目（与 Google 无关联）· 早期曾用名 MAGA · MIT License</sub>
