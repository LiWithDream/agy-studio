<!-- BEGIN maga-anchors-rule -->
## AGY Studio · 统一记忆与防漂移规则（`maga-anchors`）

- **`anchor`**（`kind`、`text`、可选 `scope: "session" | "project"` 与 `when`）：自包含一句话写清对象、结论与生效前提 `when`；默认 `session` 仅保当前对话防漂移，仅跨对话长期死胡同/边界才标 `project`（进入项目 `k/5` 待提炼池，子智能体不入池）；跳过常规进度流水账。
- **`memory_note`**（`topic`、`text`、可选 `replaces` / `source`；`<= 3` 条/会话）：开启对话记忆时，将已核实的跨对话死胡同或环境怪癖写入 `.agents/memory/<topic>.md`（单卡 `<= 12` 条、单项目 `<= 15` 卡、`MEMORY.md` `<= 2,500` 字；满额按回执用 `replaces` 替换旧机器行，严禁覆盖手写或 `<!-- pin -->` 行，严禁复写已从 `MEMORY.md` 读到的既有条目），并在回复末尾注明路径与可撤销提示。
- **`anchor_dismiss`**（`anchorId`、可选 `reason`）：在记忆提炼对话中，对过时、含糊或仅单会话有效的候选锚点显式丢弃结案。
- **全局规则保护**：改动全局 `~/.gemini/AGENTS.md`、`~/.gemini/GEMINI.md`（或 `~/.gemini/config/` 下已部署的全局规则）前须先在对话中展示差异并获用户确认；项目级 `AGENTS.md`、`GEMINI.md`、`.agents/rules/*.md` 与各级 `SKILL.md` 无需事前请求允许（个人偏好优先落未追踪的 `.agents/rules/local-*.md`，受追踪项目规则随分支/工作树正常演进）。 <!-- why: 2026-12-22 global-only-rule-confirmation; retire: zero-silent-rule-mutation -->
<!-- END maga-anchors-rule -->
