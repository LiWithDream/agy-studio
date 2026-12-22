---
name: codex-exec
description: 通过本地 OpenAI Codex CLI 在隔离工作树内执行 `codex_exec` 和 `codex_resume`，用 `--sandbox workspace-write` 与 `owned_files` 限制写入并审计 Git 增量。
---

# AGY Studio 托管插件套件 · Codex 隔离执行（`codex-exec`）

## 能力与权限

- 启用 `codexExecEnabled` 后，在动手前将边界明确、有测试保障的非 UI 实现、局部重构、疑难非 UI 排错或独立后端、算法、评测脚本主动交给 `codex_exec`。按能力分派，无行数门槛，无需预调 `codex_quota` 或 `codex_status`。
- 常规探查、脚手架、UI/CSS、多文件衔接、琐碎修改、只读审查和宿主验证由主会话或 `maga-fleet` 按职责处理。
- `codex_exec` 和 `codex_resume` 均要求偏好中同时开启 `codexPluginEnabled: true` 和 `codexExecEnabled: true`，或使用既有覆盖项 `AGY_CODEX_EXEC_ENABLED=1`。即使用户点名也不得绕过关闭的门禁。
- 每个工作树限一个写入者。即使文件互斥，也严禁 Codex 与 `worker` 在同一检出目录并发写入。遇 `worktree_busy` 等待写入者结束。不同工作树及只读审查默认全局最多 `4` 个并发任务。
- 使用特性分支上的关联 Git 工作树，禁止分离 `HEAD`、`main`、`master` 和 `release/*`。第三方中继须经 `codexRelayAllowedRepos` 明确授权。保持 `--sandbox workspace-write` 和 `approval_policy="never"`。

## 派发与写入保护

1. 官方端点下，`codex_exec` 自动读取有效的本地配额快照，用 `codexExecMinQuotaPct`（默认 `5%`）防止写到一半耗尽配额。设置为 `0%` 或传 `AGY_CODEX_MIN_QUOTA_PCT=0` 可关闭。无新鲜快照时放行，第三方中继跳过此检查。仅查询实时配额或诊断时调用 `codex_quota`。
2. `cwd` 传工作树根目录，`owned_files` 非空，只列相对文件路径或以 `/` 结尾的窄目录前缀。新路径不得借符号链接越界。`prompt` 写明任务、按版本绑定的 `Reusable Evidence (Revision-Bound)`（精确 `file:line` 或命令退出码锚点）、可复用函数、验收条件和精确测试命令。
3. `codex_exec` 与 `codex_resume` 默认使用 `reasoning_effort: "low"`（调用时省略该参数即可，兼顾速度与额度；高强度思考留给 `codex_review`）。仅在确需升级时显式传 `medium`、`high`、`xhigh` 或 `max`。
4. 两个执行工具在工作树外提供规范化临时目录，配置 `--add-dir`、`TMPDIR`、`TEMP`、`TMP`、`NODE_DISABLE_COMPILE_CACHE=1` 和 macOS CLT Git 的 `PATH`。要求首次读取一次批量完成。主会话已确认失败则跳过编辑前复跑。编辑后只跑一次针对性验证命令，涉及 `core/shared/` 时另跑 `npm run build:hooks`。在 `checks[]` 中逐项填报 `PASS | FAIL | UNVERIFIED` 并对应验收条件与测试，通过即停；若 `checks` 为空或任一项非 `PASS`，`status: "DONE"` 自动降级为 `PARTIAL`。

## 按需采用跨模型 Spec-First TDD

适用于其他模型能把预期行为写成确定性测试的缺陷复现或边界问题。

1. 主会话先在关联工作树写测试，确认因预期原因失败，保存含未追踪文件的内容基线。
2. `owned_files` 排除所有测试文件，目录前缀也不得覆盖。提供只读规格路径和命令，只许改实现。规格与契约冲突时返回 `BLOCKED`，列明断言及契约。
3. 最多允许一次 `BLOCKED` 规格修正。主会话核实冲突，确属规格错误才修正并复跑，再续跑实现。严禁削弱有效断言。仍有分歧时先解决再派发。

## 续跑与收敛

- **策略主动收敛上限 `2` 轮**。聚焦修复、规格修正后的续跑和跨波次续跑共用这 `2` 轮 `codex_resume`。沿用绑定的 `session_id`、提供方和工作树，每轮重传非空 `owned_files`，否则返回 `codex_owned_files_required`。额度用完仍有阻塞，交回主会话。
- **工具层默认硬保护上限 `6` 轮**，可用 `AGY_CODEX_MAX_EXEC_RESUMES` 调整。硬保护不增加策略预算，任一上限先到即停。无总令牌上限，计费端点仅在显式设 `AGY_CODEX_MAX_EXEC_COST_USD` 大于 `0` 时启用金额保护。
- 仅同一工作树、分支和提供方上的紧密相关连续波次可复用会话。重新提供最新 `HEAD`、`git diff/log <prev-head>..HEAD`、本轮 `owned_files` 和验收测试。
- 遇 `codex_timeout` 核对 `resumable`、`resume_block_reason`、`session_id` 和 `changed_files`，仅当 `resumable === true` 且预算允许时直接续跑。遇 `codex_quota_exhausted` 先查审计结果和可选 `retry_hint`。任务停滞或偏离时，向 `codex_cancel` 传 `job_id`。
- `codex_status({ cwd })` 仅用于诊断门禁、CLI 可用性、`exec_enabled`、`worktree_isolation`、`repo_access` 和 `server_freshness.stale_mcp_server`。部署后检查 `codex_status.server_freshness.stale_mcp_server`，过期则重连 MCP。

## 主会话审计与汇报

- 每轮检查 `changed_files`、`commits_added`、`out_of_scope_files` 和 `protected_path_violations`。即使 `ok: true, status: "DONE"`，只要 `needs_audit: true` 就禁止合入。对照基线核查差异、暂存内容和未追踪规格，处理越界改动时保留原有工作。`.git/`、`.githooks/`、`.agents/` 及各层 `AGENTS.md`、`GEMINI.md`（含插件规则）仅由主会话处理。
- 遇 `truncated: true` 先读取 `report_path` 的完整脱敏 JSON，核查 `omitted_notes_count` 并找回所有待执行命令。区分实测命令与 `commands_reported_unobserved`。合入前独立运行针对性测试并核验结果。
- 回环绑定 `EPERM` 或宿主服务受限导致必检项未跑时，保持 `PARTIAL`，由主会话在同一工作树的宿主环境执行原命令。禁止只为重试受限检查而续跑。
- 用平实语言说明改动、验证成败和剩余阻塞，保留待执行命令原文。不得照搬 `risks_or_notes` 或添加猜测性免责说明。
