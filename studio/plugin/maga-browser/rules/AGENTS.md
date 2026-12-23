<!-- BEGIN maga-browser-rule -->
## AGY Studio · 浏览器路由（`maga-browser`）

- 优先 CLI、API 或读文件（T0）；公开静态页用 `lightpanda`（T0.5）。
- 默认隔离命名槽位（T1）；仅需已登录会话时用配对配置（T2，`AGY` Tab Group 隔离）。
- 操作前先 `browser_observe` 并用 `@r<rev>:<idx>`；过期重观察，遇审批、人工接管或 `outcome_unknown` 停手，严禁盲点坐标、脚本求值或提 Cookie。
- T0–T3 路由、批处理与恢复见 `browser-automation` 技能。
<!-- END maga-browser-rule -->
