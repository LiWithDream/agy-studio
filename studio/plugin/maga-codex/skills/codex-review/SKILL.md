---
name: codex-review
description: 通过本地 OpenAI Codex CLI 的 `codex_review` 做跨模型只读代码审查和设计分析，限制中继可访问仓库并清理残留进程。
---

# AGY Studio 托管插件套件 · Codex 交叉审查（`codex-review`）

## 适用范围与只读边界

- 其他模型编写的实质性非 UI 改动合入前、门禁选中 Codex 或用户明确要求时，主动调用 `maga-codex` 的 `codex_review`。审查权限独立于写入开关 `codexExecEnabled`。
- 适合后端逻辑、并发、状态机、安全边界和具体代码或数学事实核查。跳过琐碎修改、样式细节与开放式构思。避免对探索、原型或一次性实验脚本强加生产级防御要求。严禁用审查取代 `maga-fleet` 的 `scout`、`runner`、`worker` 常规分工。
- 全程 `--sandbox read-only`，禁止写工作区。操作系统仍可读取 `cwd` 外的文件，必须保留中继仓库白名单，将 `files` 限在 `cwd` 内。
- 作者与审查者分离。主会话先核对 `file:line` 原文、运行相关本地测试，过滤推测和琐碎 `P2`，再向用户说明实际影响。不得将审查意见当作定论或照搬术语。

## 发起审查

1. 直接派发，无需预调 `codex_status` 或检查配额。传工作树或仓库根目录 `cwd` 和聚焦差异、约束与风险的 `prompt`，严禁传密钥。`reasoning_effort` 默认 `"high"`（与执行阶段默认 `"low"` 区分）；可选 `diff_base`、`files`、`mode`、`model`、`reasoning_effort`（`low`、`medium`、`high`、`xhigh`、`max`）和 `timeout_sec`。
2. `code_review` 的 `diff_base` 默认为 `HEAD`，可传 Git 引用或用 `"none"` 关闭注入。自动注入脱敏 `git diff -U3`（`<= 25KB`）及省略、二进制、未追踪文件清单。审查前后工作树指纹变化时返回 `HOLD` 和 `receipt_credited: false`。
3. 两种模式均禁止跑测试、构建、内联 JSDOM 或探测脚本。只读 Shell 检查按批执行，首轮 `<= 5` 条命令，`R2+` 每轮 `<= 2` 条。

## 模式与裁决

两种模式都返回 `verdict`、通俗的 `summary`、`commands_run`、`git_stat`、`usage` 和 `estimated_cost_usd`。

- **`mode: "code_review"`（默认）**。返回最多 5 条 `findings`，每条注明 `P0` 至 `P2`、`line_range`、`failure_scenario` 和 `minimal_fix`。首轮须执行交付完整性核查：遗漏用户明确要求的行为、空实现桩（no-op stub）或 `TODO` 占位符一律计为 `P1`；对协调者摘要保持零信任框架，抽查 `<= 2` 个关键锚点核实原文与状态。仅可复现的 `P0` 或 `P1` 阻塞项可判 `REVISE`。缺关键证据判 `HOLD`。证据充分且无阻塞必须判 `APPROVE`，仅有已核实的 `P2` 也须通过。
- **`mode: "analysis"`**。核查影响架构、设计或实验的关键事实，返回 `ALIGN`、`CHALLENGE` 或 `REVISE`，附 `verified_evidence`（`[{ claim, source, finding }]`）、`recommendations` 和最多 3 条重大 `open_risks`。认可主方向而仅有轻微保留时判 `ALIGN`，风险记入 `open_risks`。`analysis` 与 `ALIGN` 仅用于方案对齐，绝不推进代码审查基线。

## 会话、范围锁与升级

- `code_review` 默认 `ephemeral: false`，省略 `--ephemeral` 并返回服务绑定的 `session_id`。仅一次性审查传 `ephemeral: true`。`analysis` 默认 `ephemeral: true`，需追问时首轮指定 `ephemeral: false`。
- 第二轮起沿用 `session_id`、`cwd`、`mode` 和提供方。未知 ID、跨模式（`exec`、`code_review`、`analysis`）、跨目录或跨提供方一律拒绝。
- `R2+` 自动锁定 `code_review` 范围，仅复核原 `P0`、`P1`、所给修复增量及直接回归。阻塞解除即 `APPROVE`，禁止扩展到无关次生问题。`analysis` 可继续扩大问题范围。
- 已核实的 `P2` 进入积压清单，禁止轮中修补 `P2` 或做无关重构。轮间只跑受影响的测试文件，合入前再跑全量。
- **自动钩子触发**。每个 `session_id` 最多续审 `2` 轮，无总令牌上限。超限拒绝继续并返回 `codex_resume_budget_exceeded` 和 `escalate: "review-opus"`。续审超限，或针对同一状态簇（或同一差异）连续 `>= 2` 次收到非 Opus 的 `REVISE`，均触发升级。
- **人工策略触发**。遇 `HOLD` 或架构级 `P0` 争议时，由主会话主动升级。
- 以上四种情况均须停止叠补丁，将精简且核实的 `file:line` 增量交给热态 `review-opus` 仲裁。禁止重开临时审查规避上限。

## 结果与故障处理

- `verdict_warnings` 仅提示矛盾或超限，不改写裁决。包括 `contradictory_revise_no_blockers`、`contradictory_approve_with_blockers`、`findings_count_exceeded`、`open_risks_count_exceeded`。
- 结果 `> 3500` 字符或 `> 5` 条发现时，先将完整脱敏 JSON 写至 `report_path`。写入失败则内联全文。遇 `truncated: true` 时先读全文，摘要按 `P0 > P1 > P2` 排序，禁止隐藏阻塞项，省略的 `P2` 计入 `omitted_findings_count`。
- `commands_run` 以 CLI 实际观察并脱敏的命令为准，未观察到的自报命令单列 `commands_reported_unobserved`。仅在完全未观察到命令时采用脱敏自报。
- 仅诊断门禁、CLI、中继权限或 MCP 服务过期时调用 `codex_status({ cwd })`。若 `isThirdPartyRelay` 为 `true` 且 `repo_access.allowed` 为 `false`（`relay_repo_not_allowlisted`），立即停止并告知用户被拒的仓库路径和当前中继。可在设置的 `codexRelayAllowedRepos` 或 `AGY_CODEX_ALLOWED_REPOS` 中添加该仓库，或将 `~/.codex/config.toml` 切至 OpenAI 官方直连。禁止默认放行未列出的仓库或无关路径。
- 速率或用量受限返回 `error: "codex_quota_exhausted"` 及可选 `retry_hint`。审查失效或挂起时，向 `codex_cancel` 传 `{ job_id }` 或 `{ job_id: "all" }` 清理进程组。
