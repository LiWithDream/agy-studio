# 自治档位、趁热压缩与跨模型审查门禁

主输入框旁的单一自治胶囊（`#agy-autonomy-pill`）统一管理三套无人值守保障机制，提供 `Solo / Guarded / Fleet` 三档预设，仅在代理停稳等待用户输入时安静弹出非阻塞提示。

| 预设档位 | 跨模型审查 (`opusGateMode`) | 自动压缩 (`autoCompactMode`) | 停稳核验 (`fleetVerifyMode`) | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| `solo` | `off` | `semi` | `off` | 探索性实验、写文档、零打扰 |
| `guarded` *(默认)* | `semi` | `semi` | `semi` | 日常工程开发与非阻断护栏 |
| `fleet` | `semi`（可单次切换） | `auto` | `auto` | 多仓并行协作与长时间无人值守（默认初始化 `80%` / `300k` 高水位上限） |

---

## 异常中断静默续跑（Resume）

遇到流式生成中途断连或请求超时时，`resume-detector.mjs` 从本机 SQLite 状态精准识别“未完成中断”（同时严格放行已完成的裸 `/compact` 压缩检查点），通过分割线或胶囊提示一键续跑，不在正文里塞入冗余指令。

---

## 趁热压缩、绝对 Token 上限与 EOS 泄漏熔断

Prompt Cache 在长等待后极易过期导致全量重读。`auto-compact-runner.mjs` 在满足条件时趁缓存仍热于后台触发 `/compact`，并强制受 `classifyQuietBoundary()` **安静边界守卫** 约束：

- **允许触发**：常规停稳高水位压缩、后台常驻进程（`isDaemon: true`）或无条件长定时器/Cron 等待（默认 `>= 300s`，若距下一次 Cron 触发不足 `360s` 则自动避让）。
- **严格拦截（Fail-Closed）**：有非守护命令运行中、子代理或 Workflow 活跃、存在审批/提问/`exit_plan_mode` 待确认、短定时器或带 `TimerCondition` 的定时器、以及子代理本身会话。
- **绝对 Token 上限（`autoCompactHighWaterTokens`）**：针对 `512k` / `1M` 超长上下文窗口，可配置绝对 Token 上限（`120k–800k`，在 `fleet` 预设下自动初始化为 `300k`）。开启 `highWater` 触发器后，`maga-anchors` 会同步在达到上限 `85%` 时发出锚点记录提醒，确保压缩前保留关键结论。
- **EOS 角色越界泄漏隔离与黏性熔断（`autoCompactEosLeakGuard` / `quarantineEosLeaks`）**：严格从模型回复正文（不读取原始思维链）识别代码块之外伪造的 `<SYSTEM_MESSAGE>` 轮次边界尾串。桌面端与 Remote PWA 通过可逆隔离条收起泄漏内容（`quarantineEosLeaks`），同时黏性轮次熔断器（`autoCompactEosLeakGuard`）会自动触发压缩以清理被污染的上下文，防止后续回合持续传染。

压缩请求在认领阶段实时复核检查点水位；若 60 秒内未在数据库观测到新的 `step_type = 23` 检查点，系统会自动回滚此次计数与冷却状态。

---

## 跨模型审查门禁（`Opus High | Codex` 双审查员模型）

`maga-opus-gate` 在 `plan / risk / debug / stop` 四个语义关口提供只读架构与安全审查，采用清晰的 **双审查员跨家族模型**（可在 **设置 → 模型与协同** 中切换）：

- **双独立审查员，绝不自动静默替补**：
  - **`Claude Opus 5.5 (High)`（`opus`，默认）**：通过 `swarm` 拉起只读审查员，支持多阶段热复用（`waiting` 状态零闲置 Token，仅增补修复 Diff，通过后统一 `--clear` 退场）。
  - **`OpenAI Codex CLI`（`codex`，通过可选插件 `maga-codex` 启用）**：在 `--sandbox read-only` 沙箱下独立执行跨模型审查，不受 Claude / Gemini 额度下限阻塞。
  - **配额触底透明暂停**：当 Claude 5 小时或周剩余额度触及下限时，系统自动暂停自动门禁并在底栏弹出手动确认胶囊，**绝不静默降级替换为其他模型**。
- **Codex 深度审查与架构分析（`maga-codex`）**：
  - 同时支持对抗式 **`code_review`**（聚焦 `<= 5` 项高影响缺陷）与 **`analysis`** 架构评估模式（输出 `ALIGN | CHALLENGE | REVISE` 结论、`verified_evidence`、`recommendations`、`open_risks` 以及由 CLI 实测记录的 `commands_run` 台账）。
  - 支持可选的非临时只读 **`session_id` 续审**，强绑定规范化 `cwd`、模式与服务商（限制 `<= 2` 轮续审 / 累计 `2M` 输入 Token，超过 `3,500` 字符自动落盘脱敏侧载报告）。
  - **双槽 OAuth / API-Key 通道配置**：可在设置中分别配置官方 ChatGPT/Codex OAuth 订阅通道与第三方 API-Key 中转通道，支持 `codexRelayAllowedRepos` 仓库白名单与按需开启的工作树写隔离 `codex_exec`（`codexExecEnabled`）。
  - **官方 Codex 5h/7d 第三额度池**：启用官方 Codex OAuth 订阅后，桌面端额度浮窗、Overview 面板与 Remote PWA 自动新增翠绿色（`#10A37F`）Codex 5h/7d 进度池，与 **Gemini**、**Claude** 并列呈现（未配置时优雅保持双池布局）。
- **Plan-Mode 门禁与实证验收框架**：`auto` 模式下每阶段对复杂计划自动执行一次只读审查并保留计划快照，`semi` 模式则以非阻断胶囊提示。审查提示围绕 `<= 3` 条用户可观测验收标准（AC）、假设证伪、Diff 之外的宿主/数据遗漏以及实测观测证据展开。
