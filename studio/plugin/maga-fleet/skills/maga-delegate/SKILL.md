---
name: maga-delegate
description: 按 Orchestrator 两阶段分工并行派发 `scout`、`runner`、`worker`，隔离运行修复循环的上下文，明确工作区边界和精简回执要求。
---

# AGY Studio 托管插件套件 · 子智能体协同（`maga-delegate`）

按通信拓扑选择工具。独立任务单向扇出、只向协调者回报时用 `invoke_subagent`（通常并行 `2–6` 个切片，软顶 `8`）。`>=3` 条通道需要共享板交流或综合架构时用 `swarm`。`opus-gate` 指定集群审查或用户明确要求 `/swarm` 时也用 `swarm`。禁止仅按通道数切换。默认指定 `model: "gemini-4-neon-high"`，轻量只读调研可用 `model: "gemini-4-neon-low"`。仓库依赖被 Git 忽略的 `.env`、数据集、检查点或本地虚拟环境时禁止 `workspace: "share"`。

按审查门禁只保留一个热态 `review-carbon`（`model: "gemini-4-carbon-high"`），严禁常规审计，仅审 Codex 产物（含合并这些产物的双轨差异）。同波次追问复用，波次结束退役。

## 1. 角色与并发

| 角色 | 模型 | 并发 | 职责 |
| --- | --- | --- | --- |
| `scout` | `flash`（默认） | 通常 `2–6`，并发上限 `6–8` | 首轮并查路径、样式、调用方、历史、日志、`search_web` 文档或只读 SSH。每人一问，遵循「深查窄报：探索不省步、回执才精炼」，只取证，严禁出具 `PASS`、`✅` 或 `APPROVE`；复杂因果链/跨模块根因排查允许主会话显式升档。 |
| `runner` | `inherit` | `1–2` | 单线程运行修复循环（预计 `>= 3` 次或日志量大），含远程 SSH、容器或批量联调自检、环境排错、构建和测试修复。长异步等待由主会话用原生定时器接管。 |
| `worker` | `inherit` | `2–6` | 按互斥的 `Owned files` 并行实现小范围 UI、衔接代码、测试或配置。 |

模型以自定义代理 YAML 的 `model` 为准，默认不通过 `invoke_subagent(Model)` 覆盖；`scout` 默认 `flash`（复杂因果链/跨模块根因排查允许主会话显式升档），`runner` 和 `worker` 继承当前主会话或执行器。Claude Opus 主会话派发会触发确认或保护，避免在其下运行重型 `inherit` 任务。启用 `maga-codex` 时可用 `codex_review` 跨模型审查后端。

### Orchestrator 两阶段切分

- **Step-0 编排切分**。项目默认 Orchestrator（`XHigh->High`，`Gemini 4 Neon (XHigh)` 规划，`High` 执行）。独立会话用 `Gemini 4 Hydrogen (High)`，单文件小改可用 `Gemini 4 Neon (High)`。开局即选定，宿主忽略会话中途的更改。
- **规划阶段**。仅派只读 `scout` 探查代码、日志和文档，严禁派 `inherit` 角色 `worker` 或 `runner`。
- **执行阶段**。`worker` 和 `runner` 直接继承当前执行器档位（不限模型），禁止嵌套规划模式。
- **质量验收**。`runner` 提供真实测试和环境证据，`scout` 仅核对客观来源，代码与架构交给跨模型审查（`codex_review`、`review-opus`）。高风险计划可显式写入 **Orchestrator 规划者复核** 检查点，交回保有缓存的规划者核验并直接回复。

**跨轮总并发软顶 `8`**（`max_depth = 1`），超出部分排入下一波。严禁 `fork` 或倾倒完整聊天历史，每单须独立说明目标和边界。

## 2. 拆分与派发

1. **首轮先拆未知项**。首次探索读取前，按独立问题同轮并行调用 `invoke_subagent` 派 `2–6` 个 `flash` 探查员。涉及 `>=3` 个未知文件时拆给 `2–4` 个 `scout`。每人一个问题、范围和停止条件，严禁将独立问题塞给单人串查。仅在剩余调查确实无法拆分时用一个子智能体。单次受限本地实时探测由主会话并行执行。
   - **可选代码图通道（SpannerCG）**：先拆分并派 `scout`（图查询不得成为串行前置门槛）；若目标仓库根目录存在 `.spannercg/` 或 `spannercg.json` 且宿主已连通授权 `spannercg_explore`，主会话可并行调用它并显式传入当前工作树 `projectPath`，仅用于候选路径、调用链与影响范围定位。
   - 未接入仓库直接走原检索流程；遇错树、陈旧告警、不可达或权限受限时回退原生检索，若影响覆盖范围须明示；严禁自动执行 `setup`、`index`、`sync`、启动服务或修改配置。
2. **确定性直办与执行派工**。已知答案，或未达下方 `worker`/`runner` 并派条件且明确 `1–2` 个目标文件、改法和验证（无调用方、历史、日志、多因缺陷疑点或不可拆强依赖）时，可由主会话直办。发现未知项立即重分。用户批准计划或方向已获准执行后，首次写入前若能拆出 `>= 2` 个互斥的 UI、衔接代码、测试或配置切片，默认同轮并派 `2–6` 个 `worker`（不限执行器模型，禁主会话串改），便于回滚；共享特性工作树允许互斥切片并行写。可预见的 `>= 3` 次运行修复或大量输出的测试、环境、SSH 循环提前派 `runner`。边界明确、有测试保障的非 UI 逻辑优先派 `codex_exec`（Codex 禁用或工作树不合规时回退 `worker`；每工作树限一个 Codex 写入者，严禁与 `worker` 同树并写，混合任务改用双轨分树或同树分阶段）。
3. **计划声明**。`exit_plan_mode` 时主动选定实际执行者与并行方式（不要原样照搬候选菜单），写明 `Execution owner: High`（启用 `codexExecEnabled` 时可写 `Execution owner: High | Codex`）、`Parallel: none | invoke_subagent (2-6 parallel slices, soft cap 8) | swarm (>=3 shared-board)` 和 `Verify: exact host/test command or live observation`。逐步注明角色、目标路径、通过条件以及实际验证命令或观察项。仅提及 `scout` 或 `runner` 不代表已分配 `Execution owner`。
   - 负责人和并行方式分开选。按 `Lane: Single (High | Codex) | Dual(--base)` 声明。单个 Codex 写入者也可用 `Single`。`>= 3` 个文件确能分成独立的 Codex 后端与 Gemini UI 或衔接通道时用 `Dual(--base)`。少于 3 个文件的衔接改动、UI/CSS 和 `AGENTS.md` 留给 Gemini。
4. **独立运行修复**。即使关键路径并发为 1，预计 `>= 3` 次运行修复或大量构建、SSH、容器日志时也派 `runner`。多阶段探测有新证据可继续，停滞 `6` 次迭代或 `25` 分钟即停。成功只回传通过命令、支撑文件差异和 `Learned Env Facts`。若 `BLOCKED`，主会话按实测环境信息调整工单后最多重派一次，再自行处理或升级给用户。
5. **主线并行**。主会话处理本地 `1–2` 步确定性修改，同时并派 `scout` 或 `worker`。不得跳过复杂探索或迭代的分工。主上下文压力大（`>= 200k` / `300k`）或用户要求并排调研分支或文档时立即派 `scout`。
6. **复用与唤醒**。信任有 `file:line` 的已核实回执，避免重复读取。仅在下述复用上限内通过 `send_message` 唤醒空闲子智能体追问紧密相关事项。结束回合等待被动唤醒，禁止反复调用 `manage_subagents("list")` 和 `schedule` 轮询。
7. **完整复盘**。开放式复盘或多次运行分析先锁定 `baseline -> HEAD` 全范围，再并派 `scout` 分查，禁止过早缩至最近一次运行或提交。
8. **波次与签核**。多波工作拆成单波 PR（每个 `<= 15` 个文件）。用户批准计划或方向前严禁派实施 `worker`。审查修复轮间仅跑受影响测试文件，全量留到合入前。

## 3. 工作区与职责

`scout` 和 `runner` 默认 `Workspace: 'inherit'`。仅在 `>=2` 个 `worker` 须并行执行相互冲突的构建且不依赖忽略文件时用 `Workspace: 'share'`。该模式不复制 `.env`、`ENV.md`、数据或检查点链接、本地虚拟环境等，须回传补丁或提交信息供主会话整合。

### `worker` 两种工作树模式

1. `worktree-only` 和 `protect-main` 必须使用关联特性工作树，严禁在 `main` 修改。`observe` 只允许在指定工作区内编辑。
2. **共享工作树切片模式（默认）**。明确 `Owned files` 和 `Do NOT touch`，所有并行写入者和主会话的修改范围互斥。只跑归属文件的定向检查，严禁 `git` 写入、提交、检出、重置、全仓打包或全量 `npm test`。
3. **专属工作树通道模式**。主会话明确授权隔离工作树路径、预期分支、归属路径及允许的检查和提交后，才可在该分支执行对应操作。工作树不隔离端口、共享服务或外部构建目录。
4. 主会话负责集成、构建、全量 `npm test`、合入、推送、部署、发布及主检出目录操作，按上文分工取得证据和质量签核。

### 异步双轨三阶段

仅用于彼此独立、值得单独集成的 Codex 后端逻辑与 Gemini 实现。

1. **阶段 0，锁定契约**。主会话在 `feat/<slug>` 固定共享接口，先写 `>= 1` 条不使用模拟的生产端到消费端衔接测试并确认失败。契约和该测试均排除在 Codex 的 `owned_files` 外。
2. **阶段 1，并行实施**。用 `wt.mjs new <type>/<slug>-codex --base <type>/<slug>` 或仓库工作树命令的 `--base <type>/<slug>` 从特性分支创建子工作树。在子工作树异步启动 `codex_exec`，Gemini 在 `<type>/<slug>` 实现互斥的 UI、衔接代码和文档。中途须改契约时先 `codex_cancel` 再重新锁定。
3. **阶段 2，合并、验证、审查、清理**。两轨分别提交，子分支经 `rebase` 后用 `git merge --ff-only` 或用 `git merge --squash` 并提交，线性合入 `<type>/<slug>`。`--no-ff` 仅限外部贡献者 PR。运行衔接测试和全量测试。混合差异由 `review-carbon` 唯一权威审查，僵局交 `review-opus` 仲裁。审查通过后才清理子工作树，待 `<type>/<slug>` 合入目标集成分支后再清理子分支。

### `runner` 的可编辑范围

工单须列 `Editable harness files`（如 `scripts/smoke_*` 或测试支撑文件）、`Repro / Env gotchas`、`Target host`（最多一台）和 `Done criteria`。禁止修改核心逻辑、模型、评测或指标文件，定位到核心原因即停并交回诊断和建议差异。

## 4. 工单定位与回执

每单必填工作区或工作树路径、`Owned files` 或 `Editable harness files`、`Do NOT touch`，并注明“工作区由多人共享，严禁回退他人的改动”。

### 带定位的 `worker` 工单与精简上下文包

尽量压到约 4 行，单文件小改可简化。

- **同波次复用回执**。`>= 2` 个子智能体在同一波次先后检查或接触相同文件时（如 `scout` 到 `worker`），协调者仅可将带精确 `file:line` 或命令退出码锚点的 `scout` 记录提升为后续工单的 `Reusable Evidence (Revision-Bound)`（附 `<rev>` 与签名），避免重复全读；若核心契约前提经核实不成立，`worker` 须立即回报 `BRIEF_GAP`。
- **代码图线索核实**。`spannercg_explore` 返回的符号与路径仅作定位线索，必须实读源码验证后才可升级为 `Reusable Evidence`。
- `worker` 写明 `Owned / Do-NOT-touch`、上述可复用证据与可复用函数、精确验证命令、契约、大小和不变量。无需强制先跑 `scout` 或另设文件数上限。
- `runner` 指定 `Verify/Smoke` 或 `Iterative/Multi-Probe/E2E`、`Editable harness files`、`Exit-on-Core-Failure`（环境、依赖、支撑文件问题仍归执行员）、主机、复现条件、环境限制、阶段和完成标准。
- `scout` 提供编号问题和核实边界，或运行后取证清单（Git 版本、差异、状态、`run_id` 对应原文和未核实验收项），要求「深查窄报：探索不省步、回执才精炼」（必须实读关键实现体与调用/写入链，严禁只凭 `rg` 匹配行交差）。回执必含 `Observations` 与 `Coverage`（已查路径/分支与未查缺口），仅收事实与路径，严禁要求裁决或编辑。独立巡查波次优先新派，紧密追问可在上限内复用。

### 回执与送达

- `scout` 定点查询目标 `<= 250` 词，复杂跨文件链路目标 `<= 450` 词。`worker` 限 `<= 150` 词，`runner` 限 `<= 180` 词。后两者按需列 `Verdict/Conclusion`、`Green Command / Repro`（执行员）、`Changes / Evidence`（`file:line` 或符号、差异段）、`Learned Env Facts`、`Checks`（通过和失败数）和 `Risks / Core-Code Findings`。
- 首次 `send_message` 目标 `<= 3500` 字符，硬上限 `<= 6144` 字符。超限被拒后一次重写到 `<= 3500` 字符，禁止反复微调或拆成 `[1/2][2/2]`。
- `scout` 严禁写临时文件，只引已有路径和可复现的只读命令。`worker` 和 `runner` 将大日志或原始 JSON 写入临时目录，只传路径和摘要。
- `Recipient` 填写原派单主会话的准确 UUID。每单只成功发送一次终结回执，最终回复不得重复。发送连续失败则用简短结构化最终回复交由宿主空闲通知送达。

## 5. 上下文与生命周期

1. **上下文强制交接门槛（`420k`）**。达到 `420k` 后有 3 次工具调用宽限，用于收尾并保持可编译。随后禁止变更工具，读取与 `send_message` 仍开放。仅此时任务未完成才用 `HANDOFF_NEEDED`。
2. **五字段交接**。通过 `send_message` 发送，目标 `<= 3500`、硬上限 `<= 6144` 字符。
   - `Status` 填 `HANDOFF_NEEDED`，其他未完成状态按实填 `PARTIAL` 或 `BLOCKED`。严禁将两次失败拼成 `PASS`。
   - `Completed & Verified + paths` 列已验证产物、`file:line` 改动及临时日志或 JSON 路径。
   - `Workspace/Remote State` 列修改文件、进程及 PID、远程主机状态。
   - `Learned Env Facts` 列实测的 CLI 或环境特性。
   - `Next Concrete Step` 列下一条命令、修改或检查。
3. **复用上限**。已唤醒 `>= 2` 次且（上下文 `>= 220k` 或已报 `HANDOFF_NEEDED`）时，严禁再用 `send_message` 派新阶段。将五字段交给新建的 `0k` 上下文接手者。自动接力 `<= 2` 次，之后先与用户确认。`>5m` 等待由主会话用原生 `schedule` 接管。
4. **子智能体致命故障清理**。确认致命故障后，核对改动、远程任务和文件归属，`kill` 失败的子智能体，清理后再派替代者。
5. **最终报告转述**。用平实语言说明用户可见结果。子智能体 ID、波次、切片和 `file:line` 差异仅放在末尾的简短凭据中。

## 6. 主动交接与升级

规划中发现未知范围先并派 `scout`；获准执行后遇预计 `>= 3` 次运行修复或大量输出立即把迭代排错交给 `runner`，互斥多文件改动首写前并派 `worker`。仅当用户通过 `⚡ Boost` 确认确有架构或语义难题时使用 `/boost`。

## 7. 独立子对话（`bin/subchat.mjs`）

需派生独立顶层子对话时，从 `maga-fleet` 插件目录运行 `node bin/subchat.mjs spawn --title "检查接口" --track A --prompt "核对输入和返回值"`。默认继承当前会话 ID、项目和会话锚点，使用同步的执行模型。可用 `--parent <cid>`、`--project <id>`、`--model <id>` 指定，或用 `--spec-file task.json` 读取含 `title`、`track`、`prompt` 的对象。`--worktree sibling` 从当前 HEAD 创建独立工作树。

同一命令入口支持 `link --child <cid> --track A` 和 `unlink --child <cid>`（可重复传入子对话），`status` 查看状态，`collect --format md` 汇总本地简报，`fold --parent <cid>` 仅归档已确认空闲的子对话。创建与归档需要本机服务在线。
