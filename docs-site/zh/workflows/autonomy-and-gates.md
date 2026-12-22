# 自治档位、自动压缩与跨模型复核

跑大型重构或过夜长任务时，AGY Studio 负责把长会话稳住，在关键节点接入跨模型复核，并把无人值守控制收拢进底栏的一枚自治胶囊。

---

## 断线自动续跑与趁热自动压缩

### 断线自动续跑

遇到流式生成中途断连或请求超时时，AGY Studio 通过本机对话状态精准识别未完成的中断（自动放行已正常结束的 `/compact` 检查点），支持静默接续，不在对话中塞入多余提示词。

### 趁热自动压缩

Prompt Cache 在长等待后容易过期，导致下一轮全量重读上下文。自动压缩会在缓存过期前于后台触发 `/compact`，并严格受安静边界守卫约束：

- **允许触发**：常规回合停稳后达到高水位、后台常驻进程运行中（`isDaemon: true`），或无条件长定时器/Cron 等待（默认 `>= autoCompactMinWaitSec` 即 `300s`，若距下一次 Cron 触发不足 `360s` 则自动避让）。
- **自动避让（Fail-Closed）**：存在运行中的前台命令、活跃子代理或 Workflow、待处理的工具/计划/提问审批、短定时器或带条件的定时器，以及子代理自身会话。
- **绝对 Token 上限（`autoCompactHighWaterTokens`）**：针对 `512k` / `1M` 超大上下文窗口，可直接设定绝对 Token 阈值（`120k–800k`，`Fleet` 档位未手动配置时默认为 `300k`）。上下文触顶时触发一次性安静边界停稳提醒，让原生 `/compact` 趁 Prompt Cache 仍热时接管压缩。
- **检查点安全回滚**：若 60 秒内未观测到新的压缩检查点，系统会自动回滚该次计数与冷却状态。

---

## 跨模型复核（`Opus High | Codex | 自动路由`）

`maga-opus-gate` 以 `opusGateMode: off | on` 开关控制后台自动复核（开启后对高风险改动在落盘或收尾前自动触发，单任务通常 `0–1` 次，已移除旧版手动提案胶囊），可在 **设置 → 模型与工具** 中配置：

- **独立审查员、显式模型与零静默替换**：
  - **`Claude Opus 5.5 (High)`（`opus`，默认）**：通过 `swarm` 显式传入 `model: "claude-opus-5-5-high"` 拉起只读审查员，多轮修改期间保持 `waiting` 热待命（零闲置 Token），通过后统一退场。
  - **`OpenAI Codex CLI`（`codex`，通过可选插件 `maga-codex` 启用）**：在本地 `--sandbox read-only` 沙箱下独立执行跨家族复核，不受 Claude / Gemini 额度限制。
  - **自动路由（`split`）**：`plan` / `architect` / `brainstorm` / `ui-review`（含纯 UI `risk`）交 `review-opus`；Codex 编写或双轨混合差异交唯一权威 `review-carbon`（`model: "gemini-4-carbon-high"`）；其余非 UI 代码差异交 `codex_review`。
  - **真实入站回执校验**：`read_board` 仅记录来自审查者本体的真实裁决；`analysis` / `ALIGN` 绝不推进代码基线，`--clear --verdict APPROVE` 仅消费已观测到的审查者通过回执。
- **Codex 审查、架构分析与隔离执行（`maga-codex`）**：
  - 同时支持对抗式 **`code_review`**（聚焦 `<= 5` 项高影响问题，首轮强制交付完整性核查，将遗漏需求、空实现桩与 `TODO` 占位符判为 `P1`，并以零信任框架抽查 `<= 2` 个锚点）与 **`analysis`** 架构评估模式（输出 `ALIGN | CHALLENGE | REVISE` 结论、实证依据、建议、开放风险以及由 CLI 记录的 `commands_run` 台账）。
  - 支持可选的只读 **`session_id` 续审**，严格绑定规范化 `cwd`、模式与服务商（最多 `2` 轮续审，超过 `3,500` 字符自动落盘脱敏报告）。
  - **工作树隔离 `codex_exec` 与 `checks[]` 强约束**：按需开启 `codexExecEnabled` 后，每项验证须在 `checks[]` 中标明 `PASS | FAIL | UNVERIFIED`，列表为空或任一项非 `PASS` 时自动将 `DONE` 降级为 `PARTIAL`。
  - **OAuth / API-Key 双通道独立配置**：可在设置中分别配置官方 ChatGPT/Codex OAuth 订阅与第三方 API-Key 中转通道，受 `codexRelayAllowedRepos` 仓库白名单约束。
  - **Codex 5h/7d 额度池同步**：接入官方 Codex OAuth 订阅后，桌面端额度浮窗、总览页与 Remote PWA 会同步展示翠绿色（`#10A37F`）Codex 剩余额度，与 **Gemini**、**Claude** 并列显示。
- **工程方案与架构审查（`plan` / `architect`）**：从用户原始诉求逐字提取必达结果并对照方案拦截静默缩水，抽查 `<= 2` 个锚点核验关键 API、状态与归属不变量，指出最先发生的现实失败路径与最小决定性检查项，不套用产品构思豁免也不要求臆测性过度防御。

---

## 三档自治模式（`Solo / Guarded / Fleet`）

通过输入框旁的自治胶囊（`#agy-autonomy-pill`）随时一键切换三档模式。所有非紧急提醒都会等代理停稳后再安静出现，不打断思路。

| 预设档位 | 跨模型复核 (`opusGateMode`) | 自动压缩 (`autoCompactMode`) | 停稳核验 (`fleetVerifyMode`) | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| `Solo` | `off` | `semi` | `off` | 自由探索、写文档、最少提示 |
| `Guarded` *(默认)* | `on` | `semi` | `semi` | 日常开发模式，高风险改动在落盘/完成前后台自动复核 |
| `Fleet` | `on` | `auto` | `auto` | 多仓并行与无人值守（默认 `80%` 回合末自动压缩） |

![底栏自治档位胶囊在 Solo、Guarded 与 Fleet 三档间切换](/images/zh/demo-autonomy-capsule-v2.webp)
