---
name: iterm-project-status
description: Check on an iTerm project's sessions — which workers are running, done, blocked or waiting on the user — and optionally pass a message to a worker. Use when the user asks how the workers/agents/panes are doing, for a project status or standup, or to tell a worker something.
argument-hint: "[project id]"
allowed-tools: mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output
---

# Project status

1. **Find the project.** Use the id in `$ARGUMENTS`. If there isn't one, call
   `list_projects`. If there's only one project, use it; otherwise ask which.
2. **Read every pane.** `get_project` with `outputLines: 40`. Panes with
   `alive: false` were closed; report them as closed.
3. **Classify each session** from its recent output:
   - **done**: a `STATUS: done` line, or a finished summary.
   - **blocked / needs-input**: a `STATUS: blocked` or `STATUS: needs-input`
     line, or a question to the user.
   - **waiting on a prompt**: a trust, permission or confirmation prompt on
     screen. The user has to answer it in that pane.
   - **working**: output is still changing or a tool is running.
   - **idle**: at its prompt with no status line. It may need direction.
   If 40 lines aren't enough to tell, `read_terminal_output` with that
   `sessionId` and more lines.
4. **Report** one table, needing-attention rows first:

   | Pane | Label | State | Last thing it did / its question |
   | --- | --- | --- | --- |

   Then a line on overall progress against the design doc, and any deferred
   follow-up items that are now unblocked.

## Passing a message to a worker

Only when the user asks you to, or approves your suggestion:

- `write_to_terminal` with the worker's `sessionId` and the message. It is
  typed into the worker's Claude prompt and submitted.
- Keep it to **one line**: a newline submits the message early. For more
  detail, point the worker at a file.
- Only send while the worker is idle or waiting for input. If it is mid-task,
  tell the user and let them choose.
- Never answer a permission or trust prompt in a worker's pane.
- Afterwards, `read_terminal_output` on that session to confirm it got it.
