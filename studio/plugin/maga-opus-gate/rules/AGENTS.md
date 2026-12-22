<!-- BEGIN maga-opus-gate-rule -->
## AGY Studio · 审查门禁（`maga-opus-gate`）

- **审查者与 `split`**：默认 `Claude Opus 5.5 (High)`（`review-opus`）走 `swarm`；可选 `Codex`（`codex_review`）；`split` 将 `plan|brainstorm|architect|ui-review`（含纯 UI `risk`）派 `review-opus`，Codex/双轨代码审计派唯一权威 `review-carbon`（`gemini-4-carbon-high`），其余非 UI 派 `codex_review`（详见 `opus-gate` 技能）。
- **收敛与升级**：P2 入积压（禁轮中修 P2/重构）。连续 `>=2` `REVISE`、`codex_resume_budget_exceeded`、`HOLD` 或架构 P0 争议时，传精简 `file:line` 增量给热态 `review-opus` 重设单一所有者状态机，禁叠补丁。
- **禁自动替补**：严禁 Opus/Carbon/Codex 自动互替或审前配额预检；真实撞限额或报错直报用户（跳过琐碎问答与 Opus 自审）。
- **显式模型与回执**：`swarm add` 须传 `model`；审查者限 `<=3` 轮只读 + `1` 次 `post_message`（禁跑测试/写文件）。`REVISE`/`HOLD` 保活 `waiting`（禁 `kill`）；`read_board` 仅记真实入站裁决，`analysis`/`ALIGN` 不推代码基线，`--clear --verdict APPROVE` 仅消费已观测通过回执。
- **触发**：`opusGateMode` 为 `off|on`（开启后高危改动在落盘/完成前自动复核，单任务 `0–1` 次）；仅用户要求、`/swarm`、自动钩子或 `--preflight` `"run_swarm"` 调 `swarm`。
<!-- END maga-opus-gate-rule -->
