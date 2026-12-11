# 长会话工作记忆（v4）、工作区整理与经验提炼

长会话在经历多轮压缩后容易忘记用户的明确否决、已证伪的死胡同和锁定指标；而在多仓库并行推进时，已合入的旧会话、孤立工作树与过期规则也会逐渐堆积。AGY Studio 将轨迹校验的会话工作记忆、按仓库隔离的工作区整理以及零 LLM 本地经验提炼整合进同一套轻量化闭环。

---

## 长会话工作记忆 v4（`maga-anchors`）

**Lineage Working Memory v4** 不再向新窗口塞入冗长的历史转储，而是仅在 `lineage-v4/` 中沉淀经过本机轨迹校验的高信号锚点，并在压缩后按需精准恢复：

- **轨迹校验的 `anchor_record` MCP**：`maga-anchors` 内置独立本地 stdio MCP 服务，提供 `anchor_record` 工具，用于记录尚未写入 `AGENTS.md` / `GEMINI.md` 的三类持久事实：
  - `user_veto`：用户明确提出的方向否决或边界变更；
  - `verified_dead_end`：经实证跑崩或否决的死胡同（含尝试路径、实测报错/指标与可选重开条件，支持 `scope: "repo"`）；
  - `quant_anchor`：锁定的量化目标、阈值或关键指标锚点。
  每次写入都会对照本机主对话 SQLite 数据库做 fail-closed 校验、对照当前工作树规则文档去重，并结合已完成的压缩检查点（`step_type = 23, status = 3`）做遗漏比对，杜绝命令拼写误操作或无依据推断污染工作记忆。采用统计在 MCP 处理层、`PostToolUse` Hook 与脉冲采集三层联动去重，确保每条已校验锚点不会被重复计数。
- **有界压缩后重锚（Post-Compaction Re-Anchor）**：压缩完成后，`maga-anchors` 通过一次性 `PreInvocation` 注入严格限额的记忆摘要（`<= 4` 条、`<= 500` tokens），在普通回合零扰动 Prompt Cache；并在上下文接近高水位（`>= 65%` 或达到 `autoCompactHighWaterTokens` 的 `85%`）时触发记录提醒，确保关键事实在压缩前落盘。
- **可选 72 小时仓库踩坑雷达（Repo Pitfall Radar）**：标记为 `repo` 范围的已证伪死胡同，可在同一 `git-common-dir` 下的同源 Worktree 之间共享 72 小时（通过 `escort_repo_pitfalls` 按需开启，支持逐条关闭不再提示）。
- **无内容零占位护航条与安全交接**：输入框上方的护航条（`#agy-handoff-lineage-bar`）在空会话时保持 `0px` 隐藏，仅在存在已校验锚点或交接谱系时出现，展示真实工作区状态标识、逐条解决/忽略操作以及父子窗口双向跳转条。新接力窗口自动继承父窗口的模型、思考强度与关联 Worktree，并在首次人工确认前执行 `DISCUSS_PENDING` 写入拦截、自动归档父窗口并守护已退役的父定时任务。

---

## 工作区整理 v2（Workspace Hygiene v2）

在不误删聊天、不触碰未合入改动的前提下，让高频开发的仓库保持清爽：

- **按仓库收敛的概览卡片（`Overview 工作区整理`）**：通过 `git-common-dir` 归并同源 Worktree，仅展示当前仓库的待清理旧对话、孤立工作树与规则失效项，并提供只读跳转入口查看其他有待处理项的仓库；默认不主动调用 `gh` 查询远程 PR（按需通过 `--include-prs` 开启），杜绝无效噪音。
- **严格清理门槛与 Squash-Merge 孤立工作树识别**：已合入会话需同时满足 72 小时静默与提交时效门槛，并自动排除脏工作树、置顶/星标会话、运行中任务与活跃定时任务；孤立工作树检测基于 `git cherry` 识别 squash-merge 已合入分支，服务端清理时严格二次校验且保留分支引用。
- **实时规则失效缓存与稳定忽略记录**：规则结构失效检测按 `HEAD`、规则文件与 `learn-state` 实时缓存；按条目指纹（`chat:`、`wt:`、`rot:`）记录忽略状态，刷新后不会死灰复燃。
- **24 小时可撤销归档与 CLI 回退**：批量清理始终采用可逆归档（绝不调用永久删除），在桌面端概览卡片与命令行均保留 24 小时撤销回执（默认 dry-run 预览，加 `--apply` 才会执行）：
  ```bash
  node studio/cli.mjs maintain --dir .
  node studio/cli.mjs maintain --dir . --archive-merged --apply
  node studio/cli.mjs maintain --undo --apply
  ```

---

## 跨会话经验提炼（`Learn Evidence Pack`）

经验提炼完全在本机以 **纯只读确定性扫描** 完成，扫描期间 **零 LLM 调用、零读取原始思维链**：

- **捕获四类高信号样本**：同命令族在未改代码下调整参数重试成功的 **Pivot Pairs**（自动排除 TDD 正常红绿迭代与 `grep`/`diff` 返回 `1`）、连续 3 次报错后脱困的循环修复、人类中途明确发出的纠正-结果对，以及经 Git 校验的规则结构失效项（`HEAD --diff-filter=D`），并内置双向自激回声抑制。
- **使用方式**：在任意项目详情页点击 **经验提炼（Distill）**，或在终端执行：
  ```bash
  node studio/cli.mjs learn
  ```
- **交付内容**：输出控长在 `8,000` 字符以内的脱敏证据包（包裹在 `<untrusted_historical_evidence>` 隔离围栏内），附带 `git check-ignore` 路由标记（区分仓内跟踪或仅本地规则），并按 4 级机制阶梯（Skill / Hook / 规则 / 脚本）引导沉淀固化。
