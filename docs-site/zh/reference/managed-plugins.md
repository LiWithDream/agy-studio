# 7 个受管插件矩阵

AGY Studio 会将受管插件幂等同步到 `~/.gemini/config/plugins/`（Windows 下为 `%USERPROFILE%\.gemini\config\plugins\`），并自动把 Hook 执行路径固定到稳定的 Node.js 可执行文件（`stableNodePath()`），绝不改写你的个人 `~/.gemini/AGENTS.md`。

## 插件与 Hook 清单（由源码自动提取）

<!-- BEGIN GENERATED:PLUGINS -->
| 插件名 | 安装方式 | 挂载 Hook | 内置技能 / 子代理 | 职责说明 |
| :--- | :--- | :--- | :--- | :--- |
| `maga-opus-gate` | 默认安装 | `PreToolUse`, `PostToolUse`, `PreInvocation`, `Stop` | 技能 `opus-gate` | Quota-guarded Claude Opus 5.5 & optional Codex architecture, debugging & audit checkpoints for Antigravity 2.0. |
| `maga-auto-compact` | 默认安装 | `Stop` | 技能 `auto-compact` | Cache-aware automatic /compact before long schedule waits and on high context usage. |
| `maga-git-workflow` | 默认安装 | `SessionStart`, `PreToolUse` | 技能 `git-workflow`, 技能 `project-governance` | Zero-pollution tiered branch protection, parallel worktree management & per-conversation attribution across all Antigravity Git repositories. |
| `maga-anchors` | 默认安装 | `PreToolUse`, `PostToolUse`, `PreInvocation`, `Stop` | 技能 `anchors` | Lineage Working Memory v4 (anchor_record MCP nomination, post-compaction re-anchor & compaction generation tracker) and zero-LLM .agents/locks.json PreToolUse guard. |
| `maga-fleet` | 默认安装 | 无 Hook | 技能 `maga-delegate`, 子代理 `runner`, 子代理 `scout`, 子代理 `verifier`, 子代理 `worker` | AGY Studio background parallel & clean-context subagent delegation (scout, runner, worker, verifier). |
| `maga-fast-io` | 可选 (`--with-rules / -WithRules`) | 无 Hook | 无 | Optional workspace execution, batch-read, and phase-gated progress rhythm rules. |
| `maga-codex` | 可选 (`codexPluginEnabled`) | 无 Hook | 技能 `codex-exec`, 技能 `codex-review` | Optional read-only cross-family backend code review via local OpenAI Codex CLI with relay repo allowlist and orphan-proof process cleanup. |
<!-- END GENERATED:PLUGINS -->

---

## 启停与管理

- **默认与可选安装**：前 5 个核心插件在 `install` / `deploy` 时自动同步；安装时通过 `--with-rules` / `-WithRules` 启用 `maga-fast-io`，或在设置中通过 `codexPluginEnabled` 启用 `maga-codex`。
- **局部或全局开关**：在 **AGY Studio Settings** 中可单独关闭对应门禁或设为仅提示模式；运行 `npm run studio:off` 可在不卸载插件的前提下暂时关闭界面增强。
- **完整清理**：执行 `node studio/cli.mjs rollback` 或卸载脚本即可移除全部受管插件，个人聊天数据与原配置保持不动。
