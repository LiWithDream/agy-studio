# 顶栏核验合入、碰撞扫描与测试回执

在解锁合入 `main` 按钮之前，会话顶栏的 Worktree 菜单（`#agy-wt-menu`）会对当前绑定的 worktree 自动执行三项本地核验——真实退出码、测试完整度与同仓并行冲突，并在通过后提供一键复制 PR Markdown 摘要与回合停稳提醒（`fleetVerifyMode`）。

![顶栏核验合入拦截被掩盖的测试失败与跨工作树冲突，复测通过后解锁合入 main](/images/zh/demo-verify-land-v2.webp)

---

## 核验 1 与 2：真实退出码与测试完整度

`receipt-service.mjs` 与 `receipt-transcript.mjs` 直接读取本机 `transcript_full.jsonl` 中的命令执行记录，核对实际运行结果：

1. **真实退出码核对**：逐条检查 `run_command` 的真实退出状态，自动识别 `npm test || true`、`cmd; echo ok` 或管道吞掉上游测试失败等伪成功写法。
2. **测试完整度检查（`test-anticheat.mjs`）**：扫描测试 diff 中是否存在删减用例、新增 `skip`/`todo`（含 Python `pytest`/`unittest` 的 `skip`/`xfail`）或弱化断言，并标注独立跨模型审查来源（`Cross-Model ✓`）。

| 回执状态 | 含义 |
| :--- | :--- |
| `passed` | 最近一次文件改动之后，匹配测试命令实跑返回退出码 `0`。 |
| `failed` | 最近一次测试命令非零退出，或在链式/管道命令中失败。 |
| `unverified_after_edit` | 最近一次绿灯测试之后又修改过代码。 |
| `no_tests` | 当前 worktree 尚无匹配的测试执行记录。 |

---

## 核验 3：同仓库并行冲突扫描

合入前，`#agy-wt-menu` 内的碰撞雷达会对同一仓库中其他活跃 worktree 执行只读冲突扫描：

- 基于 `git merge-base` 分叉点比对 diff，并过滤内容完全一致的 Blob，避免 cherry-pick 或堆叠分支产生误报。
- 使用无副作用的内存 `git merge-tree --write-tree` 探测真实合并冲突。
- 提前标出 **Live Edit**（其他活跃 worktree 正在编辑同一文件）或 **Merge Conflict**（存在真实合并冲突块）。

---

## 本地原子合入、PR 摘要与显式推送

三项核验全部通过后，`#agy-wt-menu` 解锁本地合入操作（`landWorktreeFromReceipt`），并与工作树切换、PR 摘要导出整合在同一菜单内：

- **乐观锁与干净工作区检查**：校验目标分支的 40 位 `HEAD` SHA 乐观锁，拦截含未提交改动（`worktree_dirty`）或仍绑定运行中对话的 worktree。
- **原子 Merge（`--no-ff`）或 Squash**：完整执行仓库本地 Git Hook，若合入或 Hook 失败则原子回滚，不污染主干无关文件。
- **一键复制 PR Markdown 摘要**：将核验过的命令、退出码与变更清单整理为结构化 Markdown 复制到剪贴板，便于直接粘贴至 GitHub PR 描述。
- **显式推送勾选框**：`pushOrigin` 默认为 `false`；除非你在菜单中主动勾选推送，否则不会自动执行 `git push`。

![顶栏 Worktree 菜单用于切换与合入隔离分支](/images/zh/demo-git-worktree-v2.webp)

---

## 回合停稳核验提醒（`fleetVerifyMode`）

当绑定在关联 worktree 中的对话结束当前回合、回到空闲等待输入状态时，`verify-land-signal.mjs` 会按 `fleetVerifyMode` 更新底栏 **自治** 胶囊：

| 模式 | 对应默认预设 | 回合停稳后的行为 |
| :--- | :--- | :--- |
| `off` | `solo` | 保持静默，需要核验或合入时手动点开顶栏 `#agy-wt-menu`。 |
| `semi` | `guarded` | 当 worktree 存在未合入改动时，显示轻量非打断的核验/合入提醒胶囊。 |
| `auto` | `fleet` | 回合停稳后自动刷新就绪信号并高亮合入入口。 |
