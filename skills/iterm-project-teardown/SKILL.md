---
name: iterm-project-teardown
description: Wind down a whole iTerm project: check for unfinished or uncommitted work, then, after the user confirms, close some or all panes and remove the project. Use when the user asks to close, clean up or tear down a project, or when every worker reports done. A single finished worker: iterm-project-status.
argument-hint: "[project id]"
allowed-tools: mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__task_list mcp__iterm-mcp__task_send mcp__iterm-mcp__task_wait
---

# Tear down a project

In opencode with Code Mode, call tools inside `execute` as
`await tools["iterm-mcp"].<tool>({ ... })` (no `search` needed); batch
independent calls in one `execute`.

Closing a pane ends whatever runs in it, including a Claude worker mid-task.
Nothing here is undone easily, so check first and **never close a pane or
delete the project without the user's explicit yes in this conversation**,
even if you started this skill yourself because the work looked finished.

1. **Find the project** from `$ARGUMENTS`, or `list_projects` and ask.
2. **Check for open tasks.** `task_list` with the project id (the
   orchestrator sees every task). Note any task not `completed`, `failed`,
   `canceled` or `rejected`, and which worker holds it, especially
   `input-required`. Then `get_project` and `wait_for_sessions` for pane
   health: a permission prompt, a crash.
3. **Check for unsaved work.** Don't run git yourself: `task_send` each live
   worker (or a read-only subagent) a request to report uncommitted changes and
   unpushed commits in its `workingDirectory` in one line, and `task_wait`.
   Nobody commits or pushes for it.
4. **Confirm with the user.** Show which panes are still busy, which repos have
   uncommitted or unpushed work, and ask what to do:
   - close everything and delete the project
   - close only some panes (one `close_sessions` call, then
     `remove_session_from_project`)
   - keep the panes but delete the project record
5. **Do it.**
   - Everything: `delete_project` with `closeSessions: true`.
   - Record only: `delete_project` with `closeSessions: false`.
   Both `close_sessions` and `delete_project` answer with `worktrees`: for each
   member's git worktree, `removed` or `kept` and why. The server removes only a
   clean, pushed worktree nobody else works in, and never forces it.
6. **Report** what was closed, which worktrees were `kept` (label and reason, e.g.
   "coder-2: unpushed commits") and any repos left with uncommitted
   or unpushed work. A kept worktree is not lost: ask the worker (if it is
   still open) or the user to commit and push, then remove it with
   `git worktree remove`. A branch merged with a merge commit or a
   rebase counts as pushed. If it was squash-merged and deleted on origin, the
   check can't see it: once the user confirms the work is merged, they remove it
   by hand (`git worktree remove <path>`).
