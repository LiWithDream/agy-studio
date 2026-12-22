<!-- BEGIN maga-codex-rule -->
## AGY Studio · Codex 协同执行与交叉审查（`maga-codex`）

- **能力路由**：启用 `codexExecEnabled` 后，主动将有测试兜底、边界清晰的非 UI 逻辑、外科式重构、疑难非 UI 修错及独立后端/算法脚本前置交由 `codex_exec`/`codex_resume`（默认 `reasoning_effort: "low"` 省配额，省略参数即可；无需预调 `codex_quota`/`codex_status`，内置 `codexExecMinQuotaPct` 兜底；每 worktree 仅限 `1` 个写入者，跨 worktree/只读审查最多 `4` 并发）；UI、胶水与宿主联调留给 `maga-fleet`。非 UI 实质 diff 主动走 `codex_review`（默认 `"high"`）跨家族交叉审查（或按用户/审查门禁触发）。
- **隔离边界**：技能加载一次即可；严格遵守 `codexRelayAllowedRepos`、关联 worktree + 非空 `owned_files` 与本地测试核验。
- **收敛与升级**：`code_review` 默认 `ephemeral: false`（自动启用 `R2+` 范围锁定）；P2 进积压清单；遇 `codex_resume_budget_exceeded`、连续 `>=2` 次 `REVISE`（自动）或 `HOLD`、架构级 P0 争议（人工策略）升级至 `review-opus`。
<!-- END maga-codex-rule -->
