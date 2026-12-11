# 并行子代理、实证核验协议与 `/boost` 升级

默认插件 `maga-fleet` 提供独立上下文的并行子代理，用于调研、实现、反复运行修复与独立验收，并配合确定性父子上下文护栏与实测探针避免上下文膨胀与“仅单测误报完成”。

---

## `maga-fleet` 并行子代理编排

`maga-fleet` 是默认同步的零 Hook 受管插件，内置 4 个 `max_depth = 1` 专职子代理。仅只读勘察角色 `scout` 使用 `flash`，`runner`、`worker`、`verifier` 统一继承当前主会话旗舰模型（`inherit`）：

| 子代理 | 默认模型 | 并发上限 | 职责与安全边界 |
| :--- | :--- | :--- | :--- |
| `scout` | `flash` | 最多 5 路 | 只读源码、日志、`search_web` 与只读 SSH 勘察，输出 `<= 150` 词结构化回执（硬上限 250 词），附带精确 `file:line` 坐标。 |
| `runner` | `inherit` | 单任务 | 在限定范围内负责构建、测试或环境问题的多轮运行与修复（`<= 6` 轮），回报通过的命令、改动与环境事实。 |
| `worker` | `inherit` | 建议 3 路（完全不相交可 5 路） | 在独立 Feature Worktree 中按互不重叠的 `Owned files` 并行改码，仅跑对应单测，禁止执行 `git` 写操作或全量构建。 |
| `verifier` | `inherit` | 1–2 路 | 独立只读核验员：对比 `git diff --name-only` 是否越界，并围绕用户验收标准（AC）在真实边界上完成实证核验。 |

主底栏子代理胶囊采用固定宽度标签与活跃计数，子代理完成后即时退场无需手动逐条清理；完整角色明细与父子 `50/50` 对称分屏保留在辅助侧栏底栏。

---

## 两级 `300k` / `420k` 接力交接与父级护栏

安装 `maga-fleet` 后，`maga-opus-gate` 会为父子会话提供确定性的预算与隔离护栏：

- **子代理两级上下文门禁**：
  1. **`300k` 软着陆提醒**：提示子代理及时收敛当前原子步骤并返回结构化回执。
  2. **`420k` 强制交接门禁**：开放最后 3 次写操作宽限窗口确保文件干净可编译，耗尽后硬拦截所有写工具，要求通过 `send_message`（`<= 4,096` 字符）返回 5 字段 `HANDOFF_NEEDED` 交接单。非轮询回合自动冻结轮询计时器，并拦截非守护子代理命令中超过 `120s` 的 `sleep` / 轮询等待。
- **父级与层级护栏**：
  - 强制子代理 `max_depth = 1` 与 `send_message` `<= 4,096` 字符回执上限（大体积日志或 JSON 写入 scratch 并仅传路径与摘要）。
  - 拦截父会话重复唤醒已耗尽或已声明 `HANDOFF_NEEDED` 的子代理，引导开启全新子代理接力。
  - 拦截未经请求的顶层 Opus 或含糊 `"pro"` `CreateConversation` 请求、守卫 Opus 父会话的 `invoke_subagent` 调用，并在轮询等待或跨多模块批量改码（`>= 6` 个文件跨 `>= 2` 个目录）时给出轻量提醒。

---

## AC 驱动核验协议（`PASS | PARTIAL | FAIL`）与实证探针

`verifier` 直接对照用户验收标准（AC）和真实系统边界审查变更，而不是只重复跑作者编写的 Mock 单测：

- **`PASS`**：改动范围干净、存在明确 AC 清单，且每条必需 AC 均具备新鲜的真实环境观测证据（涉及布局或视觉 UI 改动时必须包含实机视觉/几何校验）。
- **`PARTIAL`**：单测通过，但有一条或多条边界、UI 视觉、实机运行时或平台 AC 缺少真实环境观测，或派发方未提供 AC 契约/探针（自动封顶为 `PARTIAL (no-contract)`）。
- **`FAIL`**：存在越界改动、测试/探针失败或观测到明确缺陷。

AGY Studio 提供配套的实证观测（Observed-Done）命令，可在本地一键获取真实环境证据：

```bash
# 实机 CDP DOM/几何断言、截断检测与裁剪 PNG 截图采集
npm run probe:live

# 严格只读的真实语料与冷启动影子 E2E 审计
# （覆盖 handoff-lineage.json、lineage-v4/、maga-anchors 采用率与 maintenance-snapshot.json）
npm run probe:shadow

# 单发有机触发面与提示词卫生探针（默认 dry-run；--live 支持可逆归档）
npm run probe:organic

# 零外部依赖的 84 场景并行真 Chrome UI 端到端套件（覆盖全部 3 个界面）
npm run test:ui:chrome -- --surface all

# 部署后实机冒烟 + 插件心跳新鲜度与同类偏移校验
npm run smoke:live -- --require-fresh-since-deploy
```

### 并行真 Chrome UI 端到端套件（`test:ui:chrome`）

在合入界面变更前，运行 `npm run test:ui:chrome -- --surface all` 会拉起零外部依赖的隔离式无头 Google Chrome CDP 并行工作池，跨 3 个界面并发执行 **84 个真实浏览器场景**：

- **桌面端注入界面（`40` 场景）**：覆盖 macOS 与 Windows 流畅模式（`data-agy-perf="lite"`）、深浅主题、True Glass 外观工坊、窄分屏布局、设置抽屉、额度浮窗、锚点护航条、自治胶囊与顶栏核验合入。
- **移动端 Remote PWA（`32` 场景）**：通过真实 WebCrypto 配对与本地 WebSocket 模拟网关覆盖手机到桌面多视口、文件上传/下载与 Range 媒体流、弹窗焦点陷阱以及 `>= 32px` 触控热区。
- **VitePress 文档站（`12` 场景）**：覆盖中英文页面、本地全文搜索、代码高亮与站内锚点完整性。

每个场景都会自动执行 DOM/布局、横向溢出、严重截断、层级遮挡、WCAG 2.1 AA 对比度、无障碍语义、Windows 零模糊流畅模式以及 True Glass 单层通透审计（也可用 `--surface desktop|pwa|docs` 按面筛选运行）。

---

## 连续报错两级升级与 `/boost`

当模型陷入同一报错死循环时，`maga-opus-gate` 通过增量解析 `transcript.jsonl` 里的非零命令退出码触发两级升级阶梯（中间夹杂的 `ls` / `git status` 只读探测不会重置计数）：

1. **Rung 1（同签名命令连错 3 次）**：通过一次性的 `PreInvocation` 提示，引导主模型先派发无历史包袱的 `scout` / `verifier` 做根因排查。
2. **Rung 2（再连错 2 次后回合结束）**：若客户端存在原生 `/boost` 命令，在 `#agy-autonomy-pill` 中切出需由人工确认的 **`⚡ Try /boost`** 胶囊态，并预填包含会话工作记忆（目标与已校验锚点）与失败现场的可编辑交接摘要。
