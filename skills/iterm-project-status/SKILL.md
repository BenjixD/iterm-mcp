---
name: iterm-project-status
description: Check on an iTerm project's sessions — which workers are running, done, blocked or waiting on the user — pass a message to a worker, or close a worker that has finished (after the user confirms). Use when the user asks how the workers/agents/panes are doing, for a project status or standup, to tell a worker something, or when a worker looks finished.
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
5. **Offer to close finished workers.** If any worker is **done**, follow
   "Closing a finished worker" below.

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

## Closing a finished worker

You may suggest closing a worker's pane when you judge its work is finished,
but **never close it without the user's explicit yes** for that worker, in
this conversation. Closing the pane ends that Claude session.

1. **Check it is really finished.**
   - Its last output has `STATUS: done`, or a clear finished summary, and it
     is idle at its prompt (not mid-task, not waiting on a question or a
     permission prompt).
   - If you can run shell commands, check its `workingDirectory` for
     uncommitted changes (`git -C <dir> status --short`) and unpushed commits
     (`git -C <dir> log @{u}.. --oneline`). Don't commit or push for it.
   - If anything is unclear, report it and don't offer to close.
2. **Ask the user**, one message for all candidates, and wait for the answer:

   > `<label>` (row r, column c) reports done: <its one-line summary>.
   > Repo: <clean / N uncommitted files / N unpushed commits>.
   > Close its pane? It can be reopened later with `claude --resume "<project> · <label>"` in that repo.

   Treat anything other than a clear yes for a given worker as no. A yes
   for one worker doesn't cover the others, and an earlier yes doesn't cover
   a later check-in.
3. **Close only what they approved.** `close_session` with its `sessionId`.
   Leave it in the project, so `get_project` shows it as closed (`alive:
   false`) and the record of who did what stays.
4. **Report** which panes you closed and which you left open.
