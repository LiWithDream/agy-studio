---
name: project-governance
description: 新建项目接入 Git 工作流与门禁，以及独立复发错误左移治理（Shift Left）与实机验收方法沉淀。
---

# AGY Studio 托管插件套件 · 项目治理（`project-governance`）

在 **设置 → Git 工作流** 中设置或清除项目级覆盖。集成方用 `getGitWorkflowPolicy` 查询策略、`setGitWorkflowPolicy` 更新策略、`initProjectGit` 初始化仓库。

| 模式 | 修改范围 |
| --- | --- |
| `observe` | 允许在当前检出目录日常编辑，仍检查无法撤销的操作与敏感信息。 |
| `protect-main` | 在受保护分支之外修改。 |
| `worktree-only` | 保持主检出目录停留在稳定分支（如 `main` 或运行常驻服务的集成分支），所有修改均在 `<repo>-wt/<slug>` 工作树完成。主目录运行常驻服务时选用此模式。 |

| 门禁 | 取值与作用 |
| --- | --- |
| `review` | `inherit` 继承全局 Opus 审查设置。`off`、`semi`、`auto` 分别指定关闭、半自动和自动审查。 |
| `shellLocks` | `hook` 由钩子执行命令锁，`launcher` 交给项目启动器。 |
| `remoteKill` | `guarded` 启用共享主机清理保护，`dedicated` 允许在专用主机上扩大清理范围。 |

新项目在 `observe` 下默认 `review: off`、`shellLocks: launcher`，其余模式默认 `review: inherit`、`shellLocks: hook`。远程清理均默认 `guarded`。

单独更新门禁时，向 `setGitWorkflowPolicy` 传入 `dirPath` 和 `gatesPatch`（如 `{ "review": "semi" }`）。传 `mode: 'default'` 清除项目覆盖。用 `localOnlyPaths` 列出允许本地编辑的临时文件或目录，路径相对于项目根目录。

## 复发错误左移与验收治理（Shift Left）

- **复发错误四级左移**：同类缺陷出现 `>= 2` 次独立实例时发起专项治理（严禁在功能开发中顺手改写自身规则），按「1. 架构消除（收敛单一所有者/删除死路径）→ 2. 静态/Lint/CI 门禁（附明确修复指引）→ 3. 在旧缺陷上先红后绿的行为测试 → 4. 仅余人工判断才写文字规则」选最小有效组合。
- 项目侧可按需维护简表：`错误类 | 执行器 | 反例 | 剩余判断`。机械执行器经反例验证覆盖后，单独退役被替代的文字规则，避免在规则文件中长期残留通用 `retire` 标记。
- **五项实机验收沉淀**：对重复需要实机验收的仓库，按 `surface`（交互面）、`run`（启动）、`drive`（驱动）、`observe`（观测）、`isolate`（隔离）五项沉淀已跑通命令至项目文档或本地技能。
- **规则行为变更对照**：修改技能或提示词行为时，用固定正例、反例与越权样例核对误触发、漏触发与越权边界。
