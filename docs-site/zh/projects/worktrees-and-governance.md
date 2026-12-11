# Worktree 隔离、仓库护栏与治理配置

AGY Studio 为每场并发对话分配独立的 Git worktree，多个任务同时修改同一个仓库也互不干扰，`main` 始终保持干净。

---

## 一场对话一个 Worktree

点开会话顶栏的 Worktree 菜单（`#agy-wt-menu`），即可查看当前分支、切换关联 worktree、就地新建工作树，或在合入前发起核验与合入（详见 [核验与合入](/zh/workflows/verify-and-land)）。

- **顶栏就地创建与切换**：无需离开当前对话即可新建分支和关联 worktree，每场会话绑定到独立工作目录。
- **CLI 工具**：也可在任意 Git 仓库使用全局 `maga-git-workflow/bin/wt.mjs`，或在 AGY Studio 仓库内运行 `npm run wt:new -- <type>/<slug>`、`npm run wt:list` 与 `npm run wt:clean -- <type>/<slug> --delete-branch`。

![顶栏对话级 Git worktree 切换与创建](/images/zh/demo-git-worktree-v2.webp)

---

## 仓库级保护策略

在 **设置 → Git 工作流** 中按仓库配置保护等级；清除覆盖项即可恢复继承默认策略。策略保存在 `~/.gemini/antigravity/anti-claude/` 目录下。

| 保护等级 | 改动路由方式 | 适用场景 |
| :--- | :--- | :--- |
| `observe` | 允许在当前工作目录直接编辑；不可逆操作与敏感信息拦截仍生效。 | 科研实验仓、临时草稿或单分支小项目 |
| `protect-main` | 禁止直接改动受保护主干分支（`main` / `master`），引导至特性分支或 worktree。 | 拥有受保护集成分支的常规代码仓 |
| `worktree-only` | 所有代码改动均须在关联 worktree 中进行，主工作目录始终保持干净稳定。 | 运行常驻后台服务或高频多分支并行的主仓 |

项目门控设置还可按仓库指定审查门禁是否继承全局配置、命令锁执行方式，以及远程进程清理按共享主机还是专用主机规则处理。

---

## Projects 总览与工作区整理

打开 **Projects** 视图，集中掌握所有仓库的活跃会话、后台任务与关联 worktree：

- **项目详情**：查看仓库改动 diff、编辑项目说明，或触发 **经验提炼（Distill）** 将重复出现的修法沉淀为项目规则。
- **按仓库清理**：集中查看已合入或陈旧的会话，以及 squash-merge 后残留的孤立 worktree，支持按仓库一键归档清理并提供 24 小时可逆撤销（详见 [工作记忆、工作区整理与提炼](/zh/workflows/lineage-and-learn)）。

![Projects 多仓库总览](/images/zh/projects-hub-v2.png)

---

## 仓库治理配置文件

仓库根目录 `.agents/` 下的两个可选 JSON 文件用于声明仓库级本地规则，由受管插件在本地直接校验：

- **`.agents/locks.json`**（`maga-anchors`）：零模型调用的本地 `PreToolUse` 确认门禁，在文件修改或终端命令执行前生效，支持：
  - `lockedFiles`：受保护的仓库相对路径（`path`、`quote`、`source`）。
  - `paramLocks`：锁定的环境变量或命令参数值（`key`、`expected`、`quote`）。
  - `bannedPatterns`：按 `appliesTo`（`["shell"]` / `["file"]`）作用域匹配的正则禁用规则，支持 `excludeFiles` 与 `reopenIf`。
- **`.agents/review-gate.json`**（`maga-opus-gate`）：扩展默认高风险审查触发条件的可选仓库配置，支持：
  - `highRiskPaths`：触发审查的仓库相对路径或 glob。
  - `deployCommands`：视为部署操作的命令前缀列表。
  - `longRunningPatterns`：识别长时任务的正则列表。
  - `hazardBins`：执行前需确认的高风险可执行文件名列表。
