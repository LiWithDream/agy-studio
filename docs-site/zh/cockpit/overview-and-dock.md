# 桌面工作台：侧栏、额度、模型菜单与外观工坊

AGY Studio 围绕多项目管理、实时额度与遥测、精简模型与输入区控制、以及界面视觉定制四部分重塑桌面体验，全部基于本机只读 SQLite 数据与原生界面布局实现。

---

## 多项目侧栏与 Projects 总览

无论同时打开几个仓库、几十场对话，全部按项目归入统一侧栏与 **Projects** 总览页；顶栏持续显示当前仓库、分支与会话标题，方便快速切换上下文。

- **活跃状态标识**：侧栏条目直观区分主推理（`orbit`）、子代理（`subagent`）、后台命令（`command`）、定时等待（`timer`）、后台挂起（`bg-wait`）与待审批锁。
- **条数上限与排序**：支持设置单项目与全局展示条数上限（`sidebarProjectCapEnabled`、`sidebarProjectMaxPerProject` 默认 `4`、`sidebarProjectMaxTotal` 默认 `8`），提供 4 种排序模式（`sidebarProjectSortMode`：`recent`、`fixed`、`name`、`usage`）及排序冷却（`sidebarProjectSortCooldownSec`，默认 `300` 秒），避免点击时列表跳动。
- **Projects 总览与工作区整理**：在 **Projects** 集中查看各仓库的活跃会话、后台任务与关联 worktree，也可按仓库清理已合入/陈旧会话与孤立 worktree，并保留 24 小时可逆归档撤销（详见 [Worktree 与仓库治理](/zh/projects/worktrees-and-governance) 及 [工作记忆、工作区整理与提炼](/zh/workflows/lineage-and-learn)）。

![Projects 总览](/images/zh/projects-hub-v2.png)

---

## 额度与实时运行状态

右侧概览面板与额度浮窗实时呈现剩余配额与会话运行指标：

- **多池额度进度（Gemini、Claude 与可选 Codex）**：分别展示 **Gemini** 与 **Claude** 的 **5 小时** 与 **每周** 额度条；接入本地官方 ChatGPT/Codex OAuth 订阅后，自动增加翠绿色（`#10A37F`）**Codex** 5h/7d 额度池（未接入时保持双池布局）。每条进度叠加时间窗已过刻度线，方便判断消耗节奏。
- **用量明细下钻**：点击日 / 周 / 月柱状图（`overviewUsageDefaultPeriod`：`day`、`week`、`month`）可直接展开对应时段内各模型的 Token 分摊。

| 指标 | 显示位置 | 配置项 / 说明 |
| :--- | :--- | :--- |
| 5 小时与每周额度 | 概览面板与额度浮窗 | `quotaDisplayMode`（`used` / `remaining`）；叠加时间进度刻度 |
| 上下文占用与压缩提示 | 上下文卡片 | 缓存命中 + 新增输入 / 窗口上限；`60%` / `75%` 提示压缩（`autoCompactThresholdPct`） |
| Prompt Cache 命中率 | 上下文卡片 | 实时命中百分比与会话均值 |
| 累计输出与压缩次数 | 概览与上下文卡片 | 当前会话累计输出 Token 与压缩代次计数 |
| 生成速度（`tok/s`）与 TTFT | 底栏遥测胶囊 | 实时生成速率与首字延迟，支持 4 档窄屏自适应 |

---

## 模型菜单、Orchestrator 与对话区优化

底栏两行输入区与模型选择器把路由开关、思考强度与流式阅读体验收拢在一起（审查门禁、Codex 通道与视觉主题位于 **设置 → 模型与协同**）：

- **集成 Orchestrator 开关**：Orchestrator 开关直接位于模型菜单内思考强度滑块正上方；新建对话时可直接挑选自定义子代理，轻量执行模型选择跨重启保留。
- **模型列表与按家族记忆思考档位**：支持折叠不常用家族、隐藏闲置模型（`customizeModelList`、`hiddenModels`）与角标（`hideModelTags`），并按模型家族记住默认思考强度（如 `Gemini 4 Neon` 默认 `high`）。
- **即时退场子代理胶囊与分屏**：活跃子代理显示在底栏固定宽度胶囊（`subagentFooterEnabled`），任务结束后即时退场；悬停提示与侧栏底栏保留完整角色名及 `50/50` 父子分屏视图。

![集成 Orchestrator 开关与思考强度滑块的模型菜单](/images/zh/demo-model-menu-v2.webp)

对话阅读与编辑交互同步精简：

- **置顶步骤计划条（`#agy-step-plan-bar`）**：固定在输入框正上方，展示 `done/total` 进度、当前步骤标题与可展开任务清单，全部完成后自动收起（`stepPlanDockEnabled`）。
- **工具调用自动折叠**：运行中的 `tool-group-collapsible` 卡片默认收起为单行，同时保持待审批卡片展开，并尊重手动点开或收起状态（`collapseToolDetails`）。
- **长代码折叠与原地编辑重发**：超过 40 行的代码块自动折叠（`uiModules.claudeUxCodeFold`），阶段摘要归入 `Worked for`；点击已发消息可原地修改，确认 **重发** 前下方已有回复保持可见供对照。

---

## 外观工坊定制与中文化

在 **AGY Studio 设置 → 语言与外观 → 外观工坊** 中定制整套桌面视觉，同时保持正文、Diff 与代码清晰锐利：

- **10 款内置壁纸 + 拖拽、粘贴与上传**：可在 **默认纯色**（`none`）、10 款明暗内置壁纸（星夜霓虹、樱雨黄昏、静谧书屋、澄澈海风、紫藤月影、极光雪境、晨光花房、绯红竹林、银河列车、琥珀咖啡馆）间切换，或通过文件选择、拖拽放入、剪贴板粘贴导入本地 **PNG / JPEG / WebP** 图片（上限 **8 MB**，按魔数校验并原子保存至 `~/.gemini/antigravity/anti-claude/wallpapers/`）。
- **通透质感与可读性控制**：独立调节 **壁纸不透明度**（`appearanceWallpaperOpacity`，`0–100%`，默认 `35%`）、**背景柔焦模糊**（`appearanceWallpaperBlur`，`0–32px`，默认 `8px`）与 **对比度遮罩**（`appearanceWallpaperDim`，`0–85%`，默认 `35%`）。单层通透消除了多层不透明外框，正文与代码块始终锐利；输入框不施加 `backdrop-filter`，避免 `@`/`/` 提及浮层被裁切；内置壁纸按浅色/深色基调自动适配遮罩对比度。
- **7 套强调色与 3 档圆角**：`appearanceAccent` 提供 `default`（蓝）、`terracotta`（暖陶）、`indigo`（靛蓝）、`emerald`（松绿）、`rose`（玫红）、`amber`（琥珀）、`mono`（极简灰），深浅模式均满足 **WCAG 2.1 AA**（`>= 4.5:1`）对比度；`appearanceRadiusScale` 支持 `compact`、`default`、`rounded` 三档圆角。壁纸、圆角与配色单选组均支持 `Arrow` / `Home` / `End` 键盘切换。
- **一键重置**：随时一键恢复默认壁纸、滑块、圆角与强调色。

![外观工坊实时定制](/images/zh/demo-appearance-v2.webp)

- **简体中文与中文字号**：内置完整简体中文界面（`uiModules.i18n`）及独立 CJK 字号缩放（`cjkFontScale`：`94.5`、`95`、`100`）。
- **Windows 流畅模式**：在 Windows（`win32`）下自动启用 `data-agy-perf="lite"`，暂停内层 SVG 循环动画、隐藏窗动效与全屏 `backdrop-filter` 模糊，通过单一根观察者 `MagaKernel` 与零 `:has()` 规则保持高刷流畅。
