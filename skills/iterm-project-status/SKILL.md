---
name: iterm-project-status
description: Check on an iTerm project's sessions — which workers are running, done, blocked or waiting on the user — message one or many workers in parallel and collect their replies, or close a worker that has finished (after the user confirms). Use when the user asks how the workers/agents/panes are doing, for a project status or standup, to ask or tell one or more workers something, or when a worker looks finished.
argument-hint: "[project id]"
allowed-tools: mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__watch_project mcp__iterm-mcp__task_send mcp__iterm-mcp__task_wait mcp__iterm-mcp__task_reply mcp__iterm-mcp__task_get mcp__iterm-mcp__task_list mcp__iterm-mcp__task_cancel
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
timeout, reading panes, answering a worker's question from the design doc, and sending the next step the plan already
calls for. Don't end a turn with "Should I continue?", "Want me to keep
waiting?" or "Let me know when…". If you're waiting on the user (for
example to answer an approval prompt in a worker's pane), say in one line
what you're waiting for and keep watching.

## Checking status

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

## Watching a project

Use this after a fan-out, or when the user asks you to keep an eye on the
workers. **Never block for more than about 60 seconds in a turn**: while a
tool call is waiting you can't hear the user, and workers that need you
(a permission prompt, a question) wait too. Let the server wake you instead.

### In opencode: set up the signal once, then end your turn

1. Check the server sends events:
   `await tools.opencode.list_mcp_events({ server: "iterm-mcp" })` should
   list `worker.attention`, `worker.done` and `worker.status`. If it says
   the server sends no events (an older iterm-mcp), skip to step 3.
2. **Main signal:** one event automation per event, for the project
   (`projectId`; leave it out to cover every project). The action is a Code
   Mode script, so no model runs until there is news, and it hands you the
   worker, what happened and its STATUS line:

   ```js
   const action = (what) => ({ type: "code", code: `const d = input.event.data;
   return { send: { prompt: "[iterm-mcp ${what}] " + d.label + " (" + d.projectId + ", pane " + d.sessionId + "): " + d.kind + (d.status ? " · " + d.status : "") + (d.reason ? "\\n" + d.reason : "") + "\\nHandle it as iterm-project-status says (Handling news)." } };` });
   await tools.automation.create({ name: "<project>: worker needs attention", trigger: { type: "event", server: "iterm-mcp", event: "worker.attention", args: { projectId: "<id>" } }, action: action("attention") });
   await tools.automation.create({ name: "<project>: worker done", trigger: { type: "event", server: "iterm-mcp", event: "worker.done", args: { projectId: "<id>" } }, action: action("done") });
   ```

   `worker.attention` covers permission and trust prompts, `STATUS:
   needs-input` / `blocked`, a model the worker can't use, and a worker that
   stopped for 10 minutes without a STATUS line. Events are kept on disk and
   resume from a cursor, so a server restart doesn't lose one.
3. **Safety net:** two timers that run every 10 minutes without a model.
   The first checks the workers, in case events stop arriving, and stays
   quiet unless something needs you:

   ```js
   await tools.automation.create({ name: "<project>: safety net", trigger: { type: "every", every: "10 minutes" }, action: { type: "code", code: `const r = await tools["iterm-mcp"].watch_project({ projectId: "<id>", timeoutSeconds: 5, outputLines: 5 });
   const text = typeof r === "string" ? r : JSON.stringify(r);
   const hits = text.split("\\n").slice(1).filter(l => /"state":"(approval|needs-input|blocked|model-unavailable|done)"/.test(l) && !/"unchanged":true/.test(l));
   const key = hits.map(l => l.replace(/,"output":.*$/, "")).join("\\n");
   if (!hits.length || key === (input.state && input.state.key)) return { state: { key: input.state && input.state.key } };
   return { state: { key }, send: { prompt: "[iterm-mcp safety net]\\n" + hits.join("\\n") } };` } });
   ```

   The second tells you if iterm-mcp itself is down: opencode doesn't
   restart a local MCP server that exited, no events arrive until it is
   reconnected, and opencode skips any automation that calls an
   unavailable server (so the first timer can't report it). This one uses
   only opencode's own tool:

   ```js
   await tools.automation.create({ name: "iterm-mcp health", trigger: { type: "every", every: "10 minutes" }, action: { type: "code", code: `try {
     await tools.opencode.list_mcp_events({ server: "iterm-mcp" });
     return { state: {} };
   } catch (e) {
     if (input.state && input.state.down) return { state: input.state };
     return { state: { down: true }, send: { prompt: "[iterm-mcp health] iterm-mcp is down (" + String(e && e.message || e).slice(0, 200) + "), so no worker events are arriving. Reconnect it: /mcps in opencode, or run opencode api post /api/experimental/mcp/iterm-mcp/connect. Then check the workers with watch_project." } };
   }` } });
   ```

   It warns once per outage. Without events (step 1 failed), make the first
   timer `every: "2 minutes"` and skip the health timer (it checks for
   events, so it would always report the server as down).
4. Tell the user in one line that you're watching through automations and
   are free to take other requests, then **end your turn**. When a
   `[iterm-mcp …]` message arrives, handle it (below), then end your turn
   again.
5. When the work is over (every worker done, or the user says stop), delete
   these automations with `tools.automation.delete`. Keep the health timer if
   other projects still use iterm-mcp events.

### In Claude Code (no automations)

Watch in rounds: `watch_project` with the project id and `timeoutSeconds:
60`, handle what comes back, and call it again. The user's messages reach
you between calls, so answer them first. Post a one-line progress note every
few rounds.

### Handling news

`watch_project` (with `projectIds` for several projects) returns as soon as
one worker needs you: a STATUS line, a prompt, a stuck worker, or one stopped
for a minute without a STATUS line. Each worker comes back with a `state`
(`working`, `starting`, `idle`, `done`, `blocked`, `needs-input`, `approval`,
`unsent`, `model-unavailable`), a `reason` for the states that need action,
its last `status` line, and only the output added since you last saw it.
Workers with `unchanged: true` have nothing new; skip them. Workers marked
`interrupted` are still working; leave them alone.

Handle every worker with news in the same turn. Go by `state`, and read
`output` only for the detail:
   - **`approval`** (`needsApproval`): tell the user in one line per pane which pane (row,
     column, label) and the prompt's first line, e.g. "p2 (row 1, col 0) is
     asking to run `jot -r 1 1 10`; answer it in that pane, I'm watching."
     Never answer it yourself, and don't wait for the answer: the next event
     or check tells you when it's done.
   - **`model-unavailable`**: the agent can't send anything on that model in
     its directory (usually the repo's opencode config doesn't allow the
     provider). Restart it on an allowed model with `relaunch_agent`
     (`model`, e.g. one from `opencode models` run in that directory), and
     tell the user which worker and why.
   - **`unsent`**: text may be sitting in its input box. This is a guess
     from the screen and can be wrong (a reflowed pane), so read the pane
     with `read_terminal_output` first. Press `send_keys ["Enter"]` only if
     you can see your message or the brief in the input box; never on the
     state alone.
   - **A reason saying the pane shows another opencode session**: the
     worker's pane switched to a different tab, so what you see isn't its
     work. Ask the user to click the named tab in that pane.
   - **`starting`**: no reply on screen yet. Leave it for a round or two; if
     it is still starting, read the pane to see why.
   - **The user wants a worker on another model** (now, or "once it's
     done"): `set_agent_model` with `model`, and `when: "after-status"` for
     "once it's done". It keeps the conversation; it fails with the allowed
     alternatives if that model isn't allowed in the worker's directory.
   - **A finished worker should take the next phase** (e.g. plan →
     implement): if the rules change for everyone, update the context with
     `set_project_context` first, then `retask_agent` with the new brief
     (`prompt` or `promptFile`, and `role` if it changes). Its old STATUS
     line stops counting, so the next `done` is the new task's.
   - **`done`**: note it. `watch_project` won't stop for it again unless it
     writes something new.
   - **`needs-input`, or `idle` ending in a question**: if the design doc or the user's
     instructions answer it, send the answer (`send_to_sessions`) and keep
     watching. Otherwise ask the user; that's a real reason to stop.
   - **`blocked`**: if another worker's output unblocks it, tell it.
     Otherwise report it to the user.
   - **A decision that changes the plan for everyone**: update the shared
     context with `set_project_context`, then tell the affected workers to
     re-read the team file.
   - **`[from <label>] REQUEST: …` typed into your pane**: a worker is asking
     you for something. Answer with `send_to_sessions` if the plan or user
     instructions settle it; if it is a project-wide change, check with the
     user first, then update the context with `set_project_context`.
   - **`idle` with no status line or question**: send it one nudge, "Continue with your
     task, and end with a STATUS line." Report it if it's still idle after
     that.
   - **Nothing settled at the timeout**: everyone is still working. In
     opencode, end your turn and let the automations wake you.

When something changes, post one short progress line (e.g. "p1 done, p2
working, p3 waiting on your approval"). Don't ask whether to continue. When
every worker is done or waiting on the user, give the status table and offer
to close the finished workers.

## When A2A is on (task_* tools are listed)

Work is tracked as tasks, so use them instead of the screen where you can.
If no `task_*` tools are listed, skip this section.

- **Assign:** `task_send` (`to`, `message`) instead of `send_to_sessions`.
  Keep `send_to_sessions` for free-form chat and the user's own requests.
- **Watch in Claude Code:** `task_wait` (at most 60 s per call; pass the
  returned `cursor` to the next one). It returns changed tasks (`state`,
  `lastMessage`, `artifacts`) and an `attention` entry when a worker is stuck
  at a prompt. Handle both, then call it again.
- **Watch in opencode:** set up the automations from "Watching a project", plus
  one for `task.updated` (`projectId`; `data` has `taskId`, `status.state`,
  `from`, `to`, `by`, `summary`, `stalled?`) whose prompt names the task and
  says to handle it as below. `worker.attention` stays: it covers prompts,
  stalled tasks (`kind: "stalled"`) and crashes.
- **Handle a task change:** `input-required` or `auth-required`: answer with
  `task_reply` if the design doc or user settles it, else ask the user.
  `completed`: note the result and artifacts. `failed` or `rejected`: read the
  reason, then re-send, reassign or report it. `stalled`: read the pane, then
  `task_reply` to nudge or report it. `task_get` gives the full task;
  `task_cancel` stops one.
- **Overview:** `task_list` shows the project's tasks, newest update first
  (`state`, `to`, `from` or `contextId` narrow it; `pageSize` and
  `pageToken` page through it; `includeArtifacts: true` adds the results). Use
  it for a status table or to find what is waiting on you, e.g.
  `state: "input-required"`.
- Still read panes for what tasks can't report (approval prompts, crashes),
  and offer the team-log pane (`iterm-fanout`).

## Messaging workers

Only when the user asks you to, or approves your suggestion. This works the
same for one worker or many, and many run **in parallel**:

1. `send_to_sessions` with one `{sessionId, text}` entry per worker, all in a
   single call. Each message is typed into that worker's input box and
   submitted, and the call returns straight away. Different workers can get
   different questions.
2. `wait_for_sessions` with all their `sessionIds`, in a single call. It
   watches every pane at once and returns when every agent has stopped
   working, so the total wait is about the slowest worker's reply, not the
   sum. Use `timeoutSeconds` around 120 for a question, more for real work.
   Panes still busy come back with `settled: false`; report them as still
   working and don't wait again unless the user wants you to. To act on each
   reply as it arrives instead, pass `returnWhen: "any"` and call again for
   the rest.
3. Each worker's `output` holds only what it added since you last looked,
   which is its reply. Report them together.

Don't use `write_to_terminal` for an agent worker: it waits for the full
reply before returning, so messaging several workers that way is sequential.

The server puts `[from orchestrator]` in front of each message you send to a
worker (or `[from <your label>]` if you are a worker yourself), so workers can
tell your messages from the user's, which carry no marker. Don't type the
marker yourself. Workers may also message each other the same way; their
messages are marked with their label.

To tell replies apart from older output, tag each round of questions: start
every message with a short tag such as `[q3]`, and ask the worker to begin its
reply with the same tag. Only count a reply that carries the tag. If you can't
find the tag, say the answer is unconfirmed rather than inferring it from
timestamps.

If `send_to_sessions` flags a pane as `possiblyUnsent`, read that pane. If your
text is sitting in its input box, `send_keys` with `["Enter"]` to submit it.
Don't send the message again; that would type it twice.

Rules:
- Keep each message to one paragraph. Newlines are turned into spaces, since
  a newline would submit early. For more detail, point the worker at a file.
- Only send to workers that are idle or waiting for input. If one is
  mid-task, leave it out and tell the user.
- Never answer a permission or trust prompt in a worker's pane.

## Reading agent panes

The read tools return plain text: no colors, and only what the pane shows.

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
