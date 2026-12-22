---
name: opus-gate
description: 审查计划、UI、调试过程和代码，由 Claude Opus、Gemini 4 Carbon 或只读 Codex CLI 按检查点分工。
---

# AGY Studio 托管插件套件 · 审查门禁（`opus-gate`）

`opusGateModel` 可选 `opus`、`codex` 或 `split`。默认 `opus` 通过 `swarm` 使用 `Claude Opus 5.5 (High)`。`codex` 使用 `maga-codex` 的只读 MCP 工具 `codex_review`。`split` 逐检查点选择审查者，Carbon 仅通过此模式参与。`opusGateMode` 仅设 `off | on`：开启后对高风险改动在落盘或收尾（`stop`）前于后台自动触发审查（单任务通常 `0–1` 次），不再使用手动提案胶囊。

## `split` 路由

按顺序采用第一条匹配规则。

1. 僵局优先交 `review-opus` 仲裁，含 Codex 编写或双轨混合的差异。自动与人工升级条件见下节。显式 `overrideModel: "opus"` 也走此路由。
2. `plan`、`architect`、`brainstorm`、`ui-review` 和纯 UI 的 `risk` 交 `review-opus`。
3. 对 Codex 编写的代码或已合入此类代码的双轨混合差异，`risk`、`debug`、`diff`、`release`、`code_audit` 通过 `swarm` 派独立只读的 `review-carbon`（`gemini-4-carbon-high`，Gemini 4 Carbon High）作唯一权威审查者，防止并行审查争抢基线。`review` 或 `stop` 的审计子类型为 `diff`、`release`、`code_audit`、`risk` 时同样适用。
4. 其余代码差异交 `codex_review`。无代码审计子类型的通用 `review` 和 `stop` 交 `review-opus`。

先确定审查者，再检查主模型。Gemini Neon 和 Carbon 协调者都可派 `review-carbon`。Opus 主会话跳过 Opus 和 Carbon 检查点，仍可接受 Codex 审查。

## 升级与收敛

- **自动钩子触发**。同一状态簇或差异连续 `>= 2` 次非 Opus `REVISE`，或 `codexEscalationRequired` 置位（含 `codex_resume_budget_exceeded`）。`codex_review` 和 `review-carbon` 的连续裁决均受跟踪，按下文分别记录。
- **人工策略触发**。遇 `HOLD` 或架构级 `P0` 争议，主会话主动升级。
- 四种情况均须停止叠补丁，向热态 `review-opus` 只传核实过的精简 `file:line` 增量。状态争议按单一所有者状态机重新审视，禁止叠加计数器或临时补丁，由 Opus 裁定重设架构、降级或通过。`P2` 进入积压清单，禁止轮中修补 `P2` 或重构。
- 用户明确要求双专家或 Codex 升级时，`codex_review` 核查后端逻辑、并发、状态机、安全边界或具体代码与数学事实。计划与架构用 `mode: "analysis"`，差异用默认 `code_review`。`review-opus` 负责方向、权衡、UI 设计和架构共创。第二轮用 `post_message` 传上述增量，保留提示缓存。裁决前须在原有 `<= 3` 轮批量读取预算内对照仓库核实关键代码、CLI 或配置的可行性。

## 派发原则

**禁止审查前配额预检，严禁 Opus、Carbon、Codex 自动互替。** 运行时遇配额耗尽或模型错误，直接向用户报告。

- 用户明确要求审查或检查点时跳过 Step 0。要求与 Opus 讨论时，新开常规 Gemini 会话并通过 `swarm` 召 `review-opus`。严禁用 `CreateConversation` 创建 `claude-opus-*` 顶层会话。
- Opus 审查使用 `review-opus` 和 `claude-opus-5-5-high`。若 `opusGateModel === 'codex'`、预检返回 `reviewerModel: "codex"` 或 `dispatchTool: "codex_review"`，或用户点名 Codex，直接调 `codex_review`，无需 `swarm`。
- `codex_review` 因缺少可执行文件、中继仓库未获准、超时或结构错误而失败时，门禁保持未通过。严禁静默放行，可重跑或手动请求 `review-opus`。

## Step 0 预检与执行

自主判断需语义审查时，在调用 `swarm` 前必须预检。用户明确要求、`[MAGA Review Gate]` 或 `[MAGA Opus Gate]` 的 `PreToolUse` 计划门禁、`Stop` 自动继续钩子已触发时跳过。

```bash
node ~/.gemini/config/plugins/maga-opus-gate/hooks/gate-check.mjs --preflight --kind <plan|risk|debug|stop|review|brainstorm|architect|ui-review|diff|release|code_audit> --model "<your current model name or id>" --reason "<concise 1-line summary>" --cid "<Conversation ID>" [--files "<comma-separated paths>"]
```

`--model` 必填当前会话模型名或 ID，用于按检查点跳过自审。`--files` 传仓库相对路径以识别 Codex 产物和纯 UI 修改。`review`、`stop` 下的代码审计另传 `--audit-subtype`。仅在无会话 ID 时省略 `--cid`。

严格按返回 JSON 的 `action` 执行。

- `"skip"` 禁止调用 `swarm`，静默继续。
- `"run_swarm"` 按 `recommendedModelId` 和 `workerName` 执行下列三步。若 `dispatchTool === "codex_review"`，直接调用对应工具。

1. **按选定模型新建或复用一个审查者**
   - 禁止添加 `narrator` 或 `monitor`。`swarm add` 必须显式传入 `model`：固定配对 `review-opus` 与 `model: "claude-opus-5-5-high"`、`review-carbon` 与 `model: "gemini-4-carbon-high"`，严禁省略 `model` 或本轮中途换配。
   - 仅当已有活跃 `swarm` 时用 `swarm{action: "status"}` 检查。匹配的审查者处于 `waiting` 时用 `post_message` 增量唤醒。若同名审查者已被 `killed`，`swarm add` 会拒绝旧名，加 `-2`、`-3` 等后缀（如 `review-opus-2`）。
   - 否则创建一名审查者，例如 `swarm{action: "add", name: "review-carbon", model: "gemini-4-carbon-high", brief: "..."}`。
   - `plan`、`risk`、`stop`、`ui-review` 和 `review` 省略 `fork`。仅在 `debug` 升级确需多轮失败上下文时传 `fork: "coordinator"`。
   - 工单列活跃工作树的准确绝对路径、比较基线分支、已通过测试和不变量、按 `file:line` 主张截取的 `git diff -U3` 片段，禁止按字母顺序截断前几项。适用时附探测输出、截图或心跳等实测证据，另列 `Escape Valve`（`<= 2` 条路径）、少数或落选方案的最强论据和省略内容清单。工单落盘时，先确认 `stat.size > 0` 且必需标题齐全再调用 `swarm add`。
   - 先看所给差异，再用 `read_file` 限行读取 `<= 8` 个文件，禁止全文件扫读。并行批查限 `<= 3` 轮读取与核验，另加 `1` 轮 `post_message`，回报少于 500 词。

2. **只读核验并通过 `post_message` 回报**
   - 工单明确禁止编辑或写文件、破坏性 Shell 命令、`npm test`、`node --test` 和 `/tmp` 探测脚本。测试与不变量输出由协调者提供。要求用 `post_message` 发以 `@coordinator [done]` 开头的回执，严禁笼统禁用全部工具。
   - **代码、安全或发布审计**。给出 `Verdict`（`APPROVE`、`REVISE`、`HOLD`）和 `P0`、`P1`、`P2`（`P2` 最多 3 条），附精简 `file:line`、失败场景与最小修复。说明哪项实测可推翻风险最高的外部假设，以及差异之外可能静默失效的宿主或数据契约。桌面 CSS 或胶囊改动须有实机 `probe:host` 或实时截图。用一行 `Friction Check` 指出只增加手续而无实际安全收益的规则。
   - **工程方案与架构审查（`plan` / `architect`）**。从用户原始诉求逐字提取必达结果，与协调者方案范围逐项对照，拦截静默缩水；核验关键 API、状态与归属不变量（最多抽查 `<= 2` 个精确锚点）；指出最先发生的现实失败路径与最小决定性检查项。严禁套用产品构思的“禁止引用内部不变量”豁免，也不得要求臆测性过度防御。仅当方案依赖未经核实的决定性 API 或状态假设时，按需辅以 `codex_review(mode: "analysis")`。
   - **产品、策略或 UI 构思**。以产品共创者身份大胆提案。首轮列出隐含的历史、发布及兼容假设，交用户确认或删除，禁止引用内部不变量限制构思。提出 `>= 3` 个高用户价值方案，并回答“最有影响力却迟迟不敢做的是什么？”第二轮再评估可行性。
   - **自主或隔夜交付**。按用户优先级或产品积压清单选题，禁止仅因容易机械验证就默认做无行为变化的整理。

3. **热复用、记录裁决与退役**
   - 首次 `swarm add` 后下一轮才有 `post_message`、`read_board` 和 `swarm_wait`。用返回的 `open_board` 原行结束回合，等待 `@coordinator` 消息唤醒。收到 `@coordinator [done]` 后用 `read_board` 读取并记录来自审查者本体的真实入站裁决，简述裁决和采纳或暂缓的 `P0`、`P1` 事项。
   - 同一波次或 PR 内，遇 `HOLD` 或 `REVISE` 严禁 `kill` 当前 `review-opus` 或 `review-carbon`。保持 `waiting`（消耗 0 令牌），仅用 `post_message` 发送精简修复增量。波次边界转入无关波次或 PR 时退役 `review-carbon`，避免带入 `130k–200k` 过期上下文。
   - `swarm{action: "kill"}` 只清除活跃跟踪，不能通过门禁或推进 `lastAudited*` 基线。必须显式记录 `--clear --verdict`。`analysis` 模式的 `ALIGN` 仅用于方案对齐，绝不推进代码基线。
   - 对 `review-opus*`、`review-carbon*` 记录未通过裁决，基线保持不动。`clearGateState` 跨热复用累计 `review-carbon*` 的连续 `REVISE`，达到 `>= 2` 次触发 Opus 仲裁。`PostToolUse` 已自动消费的 `codex_review` 裁决禁止再用 `--clear --verdict REVISE` 重复计数。

     ```bash
     node ~/.gemini/config/plugins/maga-opus-gate/hooks/gate-check.mjs --clear --cid "<Conversation ID>" --dir "<active worktree path>" --verdict <REVISE|HOLD|CHALLENGE>
     ```

   - 仅当任务所有检查点确已通过并结束时，用 `swarm{action: "kill", name: "<active-worker-name>"}` 退役审查者，并明确记录通过裁决。`--clear --verdict APPROVE` 仅在已通过 `read_board` 观测到审查者真实入站 `APPROVE` 回执时方可消费并推进代码基线。

     ```bash
     node ~/.gemini/config/plugins/maga-opus-gate/hooks/gate-check.mjs --clear --cid "<Conversation ID>" --dir "<active worktree path>" --verdict APPROVE
     ```
