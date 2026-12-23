<!-- BEGIN maga-fleet-rule -->
## 子智能体协同（`maga-fleet`）

子智能体与 `swarm` 成员严禁派生或调 `swarm`（`max_depth = 1`）。

- **分工**：独立未知问题并行派 `scout`（禁单人串查）；获准写入后互斥切片并派 `worker`，多轮修复/大输出交 `runner`，测试兜底的非 UI 优先 `codex_exec`（禁同树并写）。
- **拓扑**：单向用 `invoke_subagent`；仅 `>=3` 共享板、`opus-gate` 或 `/swarm` 走 `swarm`；含 `.env`/数据/虚拟环境严禁 `workspace:"share"`；`review-carbon` 仅审 Codex 产物。
- 档位、并发与代码图见 `maga-delegate`。
<!-- END maga-fleet-rule -->
