<!-- BEGIN maga-git-workflow-rule -->
## Git 工作树（`maga-git-workflow`）

- `protect-main`/`worktree-only` 须在特性分支或兄弟 worktree 修改提交，严禁直改主目录。
- 用 Conventional Commits（`<= 72` 字）；推主分支/打 tag 前整理线性提交（`--ff-only`/`--squash`，`--no-ff` 仅限外部 PR），严禁改写已推历史。
- 接入与复发治理见 `git-workflow`、`project-governance`。
<!-- END maga-git-workflow-rule -->
