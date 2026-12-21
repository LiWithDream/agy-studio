<!-- BEGIN maga-auto-compact-rule -->
## AGY Studio · 自动上下文压缩（`maga-auto-compact`）

- 上下文达到配置阈值（默认 `80%`）后，自动压缩仅在自然回合结束（`Stop`）的两种场景触发 `/compact`（或显示确认胶囊）：后台定时等待剩余 `>= 6m`，或已干净回复用户且无活跃任务/等待——严禁打断任务中途执行。压缩前不得另写总结，将后续唤醒计划直接写入正常回合简报。
- 压缩后交接（带 `milestone-handoff` 标签）跟随当前对话模型；其余新建顶层会话（无论是否开启编排器模式）统一传入编排器执行模型 ID——严禁传 `"model": "pro"` 或直开 `claude-opus-*` 顶层会话（需 Opus 讨论时开常规会话并经 `opus-gate` 召 `review-opus`）。
<!-- END maga-auto-compact-rule -->
