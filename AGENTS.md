# 并行开发

- 每个会话独用一个 worktree 和分支，只改自己的文件。主目录留给干净的 `master`。
- 各自 `git fetch origin`，将 `origin/master` rebase 或 merge 到自己的分支，解决冲突并复测后 `git push origin HEAD:master`。
- 推送遇到主干前移就重复上一步。禁止强推，无需排队或互相通知。合入后只清理自己已合并且用完的分支和 worktree。
