---
name: iterm-project-status
description: Check on an iTerm project's sessions — which workers are running, done, blocked or waiting on the user — give workers tasks and follow them, or close a worker that has finished (after the user confirms). Use when the user asks how the workers/agents/panes are doing, for a project status or standup, to ask or tell one or more workers something (as tasks), or when a worker looks finished.
argument-hint: "[project id]"
allowed-tools: mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__task_send mcp__iterm-mcp__task_wait mcp__iterm-mcp__task_reply mcp__iterm-mcp__task_get mcp__iterm-mcp__task_list mcp__iterm-mcp__task_cancel
---

# Project status

In opencode with Code Mode, these tools live under `tools["iterm-mcp"]`: call
them inside `execute` as `await tools["iterm-mcp"].<tool>({ ... })`, with the
arguments this skill gives. You don't need to `search` for them first. Do
several calls in one `execute` when they don't depend on each other's
results.

## When to stop and ask

Keep the work moving. Stop and ask the user only:

1. Before closing panes or deleting the project.
2. When a worker needs a decision you can't make from the design doc or the
   user's instructions.
3. When something goes wrong that you can't fix: a tool error that persists,
   or a worker clearly off track.

Everything else, do without asking: waiting, waiting again after a
timeout, answering a worker's question from the design doc, and sending the next task the plan already
calls for. Don't end a turn with "Should I continue?", "Want me to keep
waiting?" or "Let me know when…". If you're waiting on the user (for
example to answer an approval prompt in a worker's pane), say in one line
what you're waiting for and keep watching.

## Checking status

1. **Find the project.** Use the id in `$ARGUMENTS`. If there isn't one, call
   `list_projects`. If there's only one project, use it; otherwise ask which.
2. **Read the tasks.** `task_list` with the project id (the orchestrator sees
   every task; `includeArtifacts: true` adds the results, `state`, `to`, `from`
   or `contextId` narrow it, `pageToken` pages). `task_get` gives one task in
   full.
3. **Check pane health.** `get_project` with `outputLines: 15`. Panes with
   `alive: false` were closed; report them as closed. Read the output only for
   what tasks can't report: a permission or trust prompt (the user has to answer
   it in that pane), a crash, a stopped agent.
4. **Classify each worker** from its tasks:
   - **done**: its tasks are `completed`.
   - **needs-input**: a task is `input-required` or `auth-required`.
   - **blocked**: `failed` or `rejected`, or waiting on another worker.
   - **working**: a task is `working` or `submitted`.
   - **idle**: no open task. It may need the next one.
   - **waiting on a prompt**: from the pane, not the task.
5. **Report** one table, needing-attention rows first:

   | Pane | Label | State | Task | Last message / its question |
   | --- | --- | --- | --- | --- |

   Then a line on overall progress against the design doc, and any deferred
   follow-up items that are now unblocked.
6. **Offer to close finished workers.** If any worker is **done**, follow
   "Closing a finished worker" below.

## Watching a project

Use this after a fan-out, or when the user asks you to keep an eye on the
workers. **Never block for more than about 60 seconds in a turn**: while a
tool call is waiting you can't hear the user, and workers that need you
(a permission prompt, a question) wait too.

### In Claude Code

Watch in rounds: `task_wait` (at most 60 s a call), handle what comes back, and
call it again with the returned `cursor`. It returns changed tasks (`state`,
`lastMessage`, `artifacts`), and an `attention` entry when a worker is stuck
(a prompt, a crash, a stalled task), since a stuck worker can't update its
task. The user's messages reach you between calls, so answer them first. Post a
one-line progress note every few rounds.

### In opencode: set up the automations once, then end your turn

1. Check the server sends events:
   `await tools.opencode.list_mcp_events({ server: "iterm-mcp" })` should
   list `task.updated` and `worker.attention`.
2. One event automation per event, for the project (`projectId`; leave it out
   to cover every project). The action is a Code Mode script, so no model runs
   until there is news:

   ```js
   await tools.automation.create({ name: "<project>: task updated", trigger: { type: "event", server: "iterm-mcp", event: "task.updated", args: { projectId: "<id>" } }, action: { type: "code", code: `const d = input.event.data;
   if (d.by === "orchestrator") return;
   return { send: { prompt: "[iterm-mcp task] " + d.taskId + " " + d.from + " → " + d.to + ": " + d.status.state + (d.stalled ? " (stalled)" : "") + (d.summary ? "\\n" + d.summary : "") + "\\nHandle it as iterm-project-status says (Handling news)." } };` } });
   await tools.automation.create({ name: "<project>: worker needs attention", trigger: { type: "event", server: "iterm-mcp", event: "worker.attention", args: { projectId: "<id>" } }, action: { type: "code", code: `const d = input.event.data;
   return { send: { prompt: "[iterm-mcp attention] " + d.label + " (" + d.projectId + ", pane " + d.sessionId + "): " + d.kind + (d.reason ? "\\n" + d.reason : "") + "\\nHandle it as iterm-project-status says (Handling news)." } };` } });
   ```

   `worker.attention` covers permission and trust prompts, a model the worker
   can't use, a crashed or stopped agent, and a task that went quiet
   (`kind: "stalled"`). Events are kept on disk and resume from a cursor, so a
   server restart doesn't lose one.
3. **Health timer:** tells you if iterm-mcp itself is down. opencode doesn't
   restart a local MCP server that exited, and no events arrive until it is
   reconnected:

   ```js
   await tools.automation.create({ name: "iterm-mcp health", trigger: { type: "every", every: "10 minutes" }, action: { type: "code", code: `try {
     await tools.opencode.list_mcp_events({ server: "iterm-mcp" });
     return { state: {} };
   } catch (e) {
     if (input.state && input.state.down) return { state: input.state };
     return { state: { down: true }, send: { prompt: "[iterm-mcp health] iterm-mcp is down (" + String(e && e.message || e).slice(0, 200) + "), so no events are arriving. Reconnect it: /mcps in opencode, or run opencode api post /api/experimental/mcp/iterm-mcp/connect. Then check the tasks with task_list." } };
   }` } });
   ```

   It warns once per outage.
4. Tell the user in one line that you're watching through automations and
   are free to take other requests, then **end your turn**. When a
   `[iterm-mcp …]` message arrives, handle it (below), then end your turn
   again.
5. When the work is over (every task finished, or the user says stop), delete
   these automations with `tools.automation.delete`. Keep the health timer if
   other projects still use iterm-mcp events.

### Handling news

Handle every change in the same turn. Go by task `state`, then by attention
`kind`.

- **`input-required` or `auth-required`:** if the design doc or the user's
  instructions answer it, `task_reply` and keep watching. Otherwise ask the
  user; that's a real reason to stop.
- **`completed`:** note the result and artifacts (`task_get`). The worker stays
  idle until you `task_send` it the next task.
- **`failed` or `rejected`:** read the reason, then re-send with a clearer
  task, reassign, or report it to the user. `task_cancel` stops an open task.
- **A finished worker should take the next phase** (e.g. plan → implement): if
  the rules change for everyone, update the context with `set_project_context`
  first, then `task_send` the new brief to it. Never use `retask_agent`.
- **A task from a worker to you** (it asked you for something): answer with
  `task_reply` or `task_send` if the plan or user instructions settle it; if it
  is a project-wide change, check with the user first, then update the context
  with `set_project_context` and tell the affected workers to re-read the team
  file.
- **`stalled`:** read the pane for a prompt or crash, then `task_reply` to
  nudge or report it. Report it if it's still stalled after that.
- **`approval`:** tell the user in one line per pane which pane (row, column,
  label) and the prompt's first line, e.g. "p2 (row 1, col 0) is asking to run
  `jot -r 1 1 10`; answer it in that pane, I'm watching." Never answer it
  yourself, and don't wait for the answer.
- **`model-unavailable`:** the agent can't send anything on that model in its
  directory (usually the repo's opencode config doesn't allow the provider).
  `relaunch_agent` with an allowed `model` (e.g. one from `opencode models`
  run in that directory), and tell the user which worker and why.
- **A crashed or stopped agent:** read the pane; `relaunch_agent` if it is
  gone, and `task_send` the work again.
- **A reason saying the pane shows another opencode session:** the worker's
  pane switched to a different tab. Ask the user to click the named tab in
  that pane.
- **The user wants a worker on another model** (now, or "once it's done"):
  `set_agent_model` with `model`, and `when: "after-task"` for "once it's
  done". It keeps the conversation; it fails with the allowed alternatives if
  that model isn't allowed in the worker's directory.
- **A decision that changes the plan for everyone:** update the shared context
  with `set_project_context`, then tell the affected workers to re-read the
  team file.

When something changes, post one short progress line (e.g. "p1 done, p2
working, p3 waiting on your approval"). Don't ask whether to continue. When
every worker is done or waiting on the user, give the status table and offer
to close the finished workers.

## Giving workers work

All work is a task. `task_send` with `to` (a label, or an array of labels) and
`message`; the worker gets a `T-n` nudge and reports through `task_update`.
Different workers need different messages: one call each. Answer a question
with `task_reply`; follow up on finished work with a new `task_send`. Don't
send to a worker's pane with `send_to_sessions` or `write_to_terminal`.

`send_to_sessions` is for shell panes and free-form chat the user asks for.
The server puts `[from orchestrator]` in front of each message you send (or
`[from <your label>]` if you are a worker yourself), so workers can tell your
messages from the user's, which carry no marker. Don't type the marker
yourself. If it flags a pane as `possiblyUnsent`, read that pane; if your text
is in the input box, `send_keys` with `["Enter"]`, and don't send it again.

Never answer a permission or trust prompt in a worker's pane.

## Reading agent panes

Read panes for health only (prompts, crashes), never for results; those are in the tasks. The read tools return plain text: no colors, and only what the pane shows.

- **Scrolled panes.** `wait_for_sessions` and `get_project` mark a pane
  `looksScrolled` when it shows Claude Code's "Jump to bottom" hint, and
  `read_terminal_output` adds a note. opencode panes never show the hint.
  Without the hint there is no sign: a
  pane that keeps showing the same old content may also be scrolled. Either
  way the worker's view is scrolled up and you aren't seeing new output. `send_keys` with `["End"]` and read again. If that doesn't help, try
  `["Escape"]`. If it's still stuck, ask the user to scroll that pane to the
  bottom.
- **Suggestions in the input box.** After a reply, Claude Code may show a
  suggested next prompt in grey in the input box. In plain text it looks
  exactly like typed input. Text in a worker's input box that you didn't send
  is most likely a suggestion: don't submit it, and don't report it as typed
  input or a sign of tampering.
- **Wrong-looking output.** If a read shows something unrelated to the
  worker's task, read it again before drawing conclusions. If it persists, run
  `list_sessions` and check the pane's name and tty match the worker.
- **Old panes.** `list_sessions` lists every pane, including ones from earlier
  runs. Pass `projectId` to see only this project's panes. Each pane also
  shows the `projectId` and `label` it's registered under, and your own pane
  is marked `isSelf`.

## Closing a finished worker

You may suggest closing a worker's pane when you judge its work is finished,
but **never close it without the user's explicit yes** for that worker, in
this conversation. Closing the pane ends that agent session.

1. **Check it is really finished.**
   - Its tasks are `completed` (`task_list`), and it is idle at its prompt
     (not mid-task, not waiting on a permission prompt).
   - If you can run shell commands, check its `workingDirectory` for
     uncommitted changes (`git -C <dir> status --short`) and unpushed commits
     (`git -C <dir> log @{u}.. --oneline`). Don't commit or push for it.
   - If anything is unclear, report it and don't offer to close.
2. **Ask the user**, one message for all candidates, and wait for the answer:

   > `<label>` (row r, column c) completed its task: <the task's one-sentence message>.
   > Repo: <clean / N uncommitted files / N unpushed commits>.
   > Close its pane? It can be reopened later with `claude --resume "<project> · <label>"` in that repo.

   For an opencode worker, say instead that it can be reopened by running
   `opencode` in that repo and picking it from the session list.

   Treat anything other than a clear yes for a given worker as no. A yes
   for one worker doesn't cover the others, and an earlier yes doesn't cover
   a later check-in.
3. **Close only what they approved**, all in one `close_sessions` call with
   their session ids.
   Leave it in the project, so `get_project` shows it as closed (`alive:
   false`) and the record of who did what stays.
4. **Report** which panes you closed and which you left open.
