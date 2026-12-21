<!-- BEGIN maga-fleet-rule -->
## 子智能体协同（`maga-fleet`）

子智能体或 `swarm` 成员严禁派生或调 `swarm`。

- **Step-0 编排切分**：项目默认 Orchestrator（`XHigh->High`，规划仅 `scout`）；独立会话用 `Gemini 4 Hydrogen (High)`（单文件小改可用 `Gemini 4 Neon (High)`）。
- **并行 Fan-Out（`invoke_subagent`，软顶 `8`；`maga-delegate`）**：首轮派 `2–6` `flash` `scout`（禁串；`>=3` 未知拆 `2–4`），`1–2` 已知直查。获准首写：`>=3` 轮修复/大输出派 `runner`，`>=2` 互斥切片并派 `2–6` `worker`（`inherit`，禁串改），非 UI 交 `codex_exec`（禁同树并写）。
- **拓扑与 `swarm`**：单向扇出 `invoke_subagent`；`>=3` 共享板、`opus-gate` 技能或 `/swarm` 走 `swarm`（`gemini-4-neon-high`/`gemini-4-neon-low`；含 `.env`/数据禁 `workspace:"share"`）。`review-carbon`（`gemini-4-carbon-high`）严禁常规审计，仅审 Codex 产物。
<!-- END maga-fleet-rule -->
