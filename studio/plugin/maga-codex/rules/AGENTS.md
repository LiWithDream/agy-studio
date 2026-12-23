<!-- BEGIN maga-codex-rule -->
## AGY Studio · Codex 协同（`maga-codex`）

- 启用 `codexExecEnabled` 后，有测试兜底的非 UI 逻辑与重构优先交 `codex_exec`/`codex_resume`（UI/胶水留 `maga-fleet`）；实质非 UI 变更主动走只读 `codex_review`。
- 严守 `codexRelayAllowedRepos`、关联 worktree 与非空 `owned_files`、单树 `1` 写入者及本地测试；不收敛或架构 P0 争议升级 `review-opus`。
- 默认参数、Spec-First 与收敛协议见 `codex-exec`/`codex-review` 技能。
<!-- END maga-codex-rule -->
