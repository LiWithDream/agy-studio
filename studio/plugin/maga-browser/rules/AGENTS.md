<!-- BEGIN maga-browser-rule -->
## AGY Studio · 浏览器自动化路由（`maga-browser`）

- **T0（直连工具优先）**：驱动浏览器前，优先使用本地 CLI、API 或直接读文件。
- **T0.5（`lightpanda` 轻量只读）**：无需登录态的公开页面抓取或静态核查，优先使用 `lightpanda` 轻量只读路径，降低内存与启动开销。
- **T1（隔离命名槽位）**：网页核查默认走隔离命名槽位（先 `browser_list_slots`，再用 `browser_open` 传 `slotId`），默认使用无头轻量运行时（`chrome-headless-shell`，空闲自动回收），干净可复现且不干扰个人浏览器会话。
- **T2（个人配置静默隔离与先观察后操作）**：仅在确需个人已登录会话时才指定配对配置（`profileId` 或 `alias`），所有任务标签页统一收拢至个人 Chrome 专用 `AGY` Tab Group 静默隔离；操作前必须先调 `browser_observe`，并严格基于带版本的语义引用（`@r<rev>:<idx>`）执行动作；已知同页连续语义操作优先使用 `browser_batch`（遇审批或人工接管立即中止）；无 DOM 输入框的 Canvas/终端类页面可用 `browser_key` 的 `text` 参数走原生键入（仍受 `RED` 敏感焦点拦截）。
- **T3（安全边界）**：严格尊重 `requires_foreground`、`target_stale`、`target_obscured`、`target_suspended` 与 `outcome_unknown` 返回——引用过期先重新观察，严禁静默降级为盲点坐标点击，严禁尝试任意脚本求值或提取 Cookie。
<!-- END maga-browser-rule -->
