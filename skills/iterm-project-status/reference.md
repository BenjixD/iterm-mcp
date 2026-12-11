# Project status: reference

Rare topics for `iterm-project-status`; read the section you need.

## Reading agent panes

Health only (prompts, crashes), never results; those are in the tasks.

- **Scrolled panes.** `wait_for_sessions` marks `looksScrolled` on Claude Code's
  "Jump to bottom" hint (`read_terminal_output` adds a note). A pane stuck on old
  content may also be scrolled: `send_keys` `["End"]` and read again; then
  `["Escape"]`; then ask the user to scroll it to the bottom.
- **Suggestions in the input box.** Claude Code may show a grey suggested prompt
  that reads like typed input. Input you didn't send is most likely that: don't
  submit it or report it as tampering.
- **Wrong-looking output.** Read again before concluding; if it persists,
  `list_sessions` (pass `projectId`; yours is `isSelf`) and check the pane's
  name and tty match the worker.

## Closing a finished worker

A member whose charter says it "closes when done" (`retire: close`, by kind unless
the member says otherwise; a team `retire: keep` keeps everyone) is closed by the server
once its task is `completed` and its pane has been idle for 60 s with no
open task: it records how to resume it, removes its worktree only if clean and
pushed, and raises `retired` (or `retire-blocked`). You do nothing then.

For any other worker you may suggest closing its pane when its work looks
finished, but **never close it without the user's explicit yes for that worker,
in this conversation** (closing ends its session).

1. **Check it is finished:** its tasks are `completed` (`task_list`) and it is
   idle at its prompt. Have the worker report its uncommitted changes and
   unpushed commits in its `completed` message (a short `task_send` asks);
   never commit or push for it. If anything is unclear, report it and don't
   offer to close.
2. **Ask**, one message for all candidates, and wait:

   > `<label>` (row r, column c) completed its task: <the task's one-sentence message>.
   > Repo: <clean / N uncommitted files / N unpushed commits>.
   > Close its pane? It can be reopened later with `claude --resume "<Kind>: <label> · <project>"` in that repo.

   For opencode, say it can be reopened by running `opencode` in that repo and
   picking it from the session list. Anything but a clear yes for a worker is
   no; a yes for one doesn't cover others or later check-ins.
3. **Close only what they approved**, in one `close_sessions` call. Leave them in
   the project (`get_project` shows `alive: false`).
4. **Report** which panes you closed and which stay open.

## Handing over to a fresh orchestrator

A long conversation costs more on every turn. For a new phase, or when asked:
1. `set_project_context` with the goal, decisions made, each worker's status
   and the next steps. The team file and `task_list` are the state; nothing else
   needs to carry over.
2. Tell the user to start a fresh conversation in this same pane (the pane is
   the orchestrator: `/clear` in Claude Code, `/new` in opencode) and say "take
   over project <id>". It reads `TEAM.md` and `task_list`, then continues. In
   opencode it deletes this session's automations (`tools.automation.list` and
   `delete`; they wake the old session) and sets up its own.
