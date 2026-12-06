---
name: iterm-project-teardown
description: Wind down a whole iTerm project — check for unfinished or uncommitted work, then, after the user confirms, close some or all of its panes and remove the project. Use when the user asks to close, clean up, stop or tear down a project, or when every worker in a project reports done. For closing a single finished worker, use iterm-project-status.
argument-hint: "[project id]"
allowed-tools: mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__task_list
---

# Tear down a project

In opencode with Code Mode, these tools live under `tools["iterm-mcp"]`: call
them inside `execute` as `await tools["iterm-mcp"].<tool>({ ... })`, with the
arguments this skill gives. You don't need to `search` for them first. Do
several calls in one `execute` when they don't depend on each other's
results.

Closing a pane ends whatever runs in it, including a Claude worker mid-task.
Nothing here is undone easily, so check first and **never close a pane or
delete the project without the user's explicit yes in this conversation**,
even if you started this skill yourself because the work looked finished.

1. **Find the project** from `$ARGUMENTS`, or `list_projects` and ask.
2. **Check for open tasks.** `task_list` with the project id (the
   orchestrator sees every task). Note any task not `completed`, `failed`,
   `canceled` or `rejected`, and which worker holds it, especially
   `input-required`. Then `get_project` with `outputLines: 15` for pane health
   only: a permission prompt, a crash.
3. **Check for unsaved work.** For each agent session with a
   `workingDirectory`, see whether the repo has uncommitted changes or
   unpushed commits (`git -C <dir> status --short` and
   `git -C <dir> log @{u}.. --oneline`, if you can run shell commands).
   Don't commit or push anything yourself.
4. **Confirm with the user.** Show which panes are still busy, which repos have
   uncommitted or unpushed work, and ask what to do:
   - close everything and delete the project
   - close only some panes (one `close_sessions` call, then
     `remove_session_from_project`)
   - keep the panes but delete the project record
5. **Do it.**
   - Everything: `delete_project` with `closeSessions: true`.
   - Record only: `delete_project` with `closeSessions: false`.
6. **Report** what was closed, and any repos left with uncommitted or unpushed
   work.
