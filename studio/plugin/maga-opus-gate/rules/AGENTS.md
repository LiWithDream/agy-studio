<!-- BEGIN maga-opus-gate-rule -->
## AGY Studio · 审查门禁（`maga-opus-gate`）

- 依据 `opusGateMode` 触发跨模型只读审查（禁跑测试/写文件）；`swarm add` 须显式传 `model`，严禁 Opus/Carbon/Codex 自动互替或审前配额预检，撞限额直报用户。
- 仅真实观测到的 `APPROVE` 回执可放行门禁，连修不收敛或架构争议升级 `review-opus`；仅用户要求、`/swarm`、钩子或 `--preflight` `"run_swarm"` 调 `swarm`。
- `split` 路由、模型 ID、回执与 CLI 细则查阅 `opus-gate` 技能。
<!-- END maga-opus-gate-rule -->
