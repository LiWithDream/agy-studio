# 顶栏核验合入、碰撞雷达与测试回执

AGY Studio 将多 Worktree 分支的核验、碰撞预警与安全合入统一收拢到会话顶栏的 Worktree 菜单（`#agy-wt-menu`），并在回合停稳时通过底部单一自治胶囊槽位给出提醒（受 `fleetVerifyMode` 控制）。

> 原桌面端全屏 `⌘J` 决策收件箱与独立 `Receipt Drawer` 浮层已精简下线；移动端 / 浏览器 Remote PWA 仍保留只读待办与回执视图。

![顶栏核验合入拦截被 || true 掩盖的测试失败与跨工作树冲突，复测真实通过后解锁合入 main](/images/zh/demo-verify-land-v2.webp)

---

## 测试回执（Evidence Receipts）如何核对真实运行结果

Studio 不以模型口头回复“测试通过”作为合入依据，而是由 `receipt-service.mjs` 与 `receipt-transcript.mjs` 直接读取本机 `transcript_full.jsonl` 中的命令记录与退出码：

1. **识别伪成功掩码**：自动识别 `npm test || true`、`cmd; echo ok` 或管道掩盖上游测试段非零退出的写法。
2. **区分 4 种明确状态**：
   - **已验证（`passed`）**：最近一次文件改动之后存在退出码为 `0` 的实跑测试。
   - **测试失败（`failed`）**：最近一次测试非零退出或管道前段报错。
   - **改后未复测（`unverified_after_edit`）**：绿灯测试之后又修改过代码。
   - **未跑测试（`no_tests`）**：当前 Worktree 内尚无测试执行记录。
3. **测试防作弊与跨模型溯源（`test-anticheat.mjs`）**：扫描测试 diff 中是否存在整段删测、新增 `skip`/`todo`（含 Python `pytest`/`unittest` `skip`/`xfail`）或弱化断言，并核对执行模型与审查模型是否不同（`Cross-Model ✓`）。
4. **一键导出 PR Markdown**：直接生成包含命令、退出码与变更摘要的 Markdown 文本供提 PR 使用。

---

## 跨 Worktree 碰撞雷达与原子合入

打开顶部 `#agy-wt-menu` 即可查看并操作：

- **碰撞雷达**：基于 `git merge-base` 分叉点 diff、同 Blob 过滤（避免 cherry-pick / 堆叠分支误报）以及无副作用的内存 `git merge-tree --write-tree`，提前标注并行 Worktree 之间存在 **同文件编辑（Live Edit）** 或 **真实合并冲突（Merge Conflict）**。
- **原子安全合入（`landWorktreeFromReceipt`）**：
  - 校验 40 位 `HEAD` SHA 乐观锁，并拦截工作区未提交（`worktree_dirty`）或仍绑定活跃对话的 Worktree。
  - 支持 `Merge (--no-ff)` 与 `Squash` 两种方式，完整执行仓库本地 Git Hook；一旦合入或 Hook 失败即原子回滚，不破坏主干未改动环境。
  - **显式推送开关**：`pushOrigin` 默认关闭，除非你在菜单内显式勾选推送，否则永远不会自动执行 `git push`。

---

## 回合停稳提醒（`fleetVerifyMode`）

当绑定在关联 Worktree 中的对话从运行转为停稳等待输入时，`verify-land-signal.mjs` 根据当前模式决定是否在底部自治胶囊显示核验/合入提醒：
- `off`（`solo` 预设默认）：保持静默，由你主动点开顶栏 `#agy-wt-menu`。
- `semi`（`guarded` 预设默认）：仅在有未合入修改时显示非打断提醒胶囊。
- `auto`（`fleet` 预设默认）：回合停稳后自动刷新就绪信号并高亮合入入口。
