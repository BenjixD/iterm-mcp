---
name: iterm-project-status
description: Check on an iTerm project's workers (running, done, blocked, waiting on the user), watch them, give them tasks and follow them, or close a finished worker (after the user confirms). Use when the user asks how the workers/agents/panes are doing, wants a project status, wants to tell or ask workers something, or a worker looks finished.
argument-hint: "[project id]"
allowed-tools: mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__task_send mcp__iterm-mcp__task_wait mcp__iterm-mcp__task_reply mcp__iterm-mcp__task_get mcp__iterm-mcp__task_list mcp__iterm-mcp__task_cancel
---

# Project status

In opencode with Code Mode, call tools inside `execute` as
`await tools["iterm-mcp"].<tool>({ ... })` (no `search` needed); batch
independent calls in one `execute`.

You plan, assign, answer and report. You don't investigate, build, run git/gh
or read code yourself: hand it to a worker (or a read-only subagent, if you
have one) and take a short summary. Every turn re-reads your whole
conversation: keep it short, and for a new phase hand over (`reference.md`).

## When to stop and ask

Ask the user only: (1) before closing panes or deleting the project; (2) when a
worker needs a decision you can't make from the design doc or the user's
instructions; (3) when something fails that you can't fix (a persistent tool
error, a worker clearly off track).

Do everything else without asking: waiting (again after a timeout), answering a
worker from the design doc, sending the next task the plan calls for. Never end
a turn with "Should I continue?" or "Let me know when…". If you're waiting on
the user, say in one line what for and keep watching.

## Checking status

1. **Find the project:** the id in `$ARGUMENTS`; else `list_projects` (one
   project: use it; several: ask which).
2. **Read the tasks:** `task_list` with the project id (the orchestrator sees
   every task; `includeArtifacts: true` adds results; `state`, `to`, `from`,
   `contextId` narrow; `pageToken` pages). `task_get` gives one (last 2
   messages; `historyLength` for more).
3. **Pane health:** `get_project`: `alive: false` panes were closed; report
   them. Prefer task state to reading screens; `wait_for_sessions` gives a state
   per pane and text only for a prompt, crash or stopped agent (the user must
   answer a prompt in that pane).
4. **Classify each worker** from its tasks: **done** (`completed`);
   **needs-input** (`input-required`, `auth-required`); **blocked** (`failed`,
   `rejected`, or waiting on another worker); **working** (`working`,
   `submitted`); **idle** (no open task); **waiting on a prompt** (from the
   pane).
5. **Report** one table, needing-attention rows first:

   | Pane | Label | State | Task | Last message / its question |
   | --- | --- | --- | --- | --- |

   Then one line on progress against the design doc and deferred items now
   unblocked.
6. If any worker is **done**, see "Closing a finished worker" in `reference.md`
   (next to this file) before offering to close it.

## Watching a project

Use after a fan-out or when asked to keep an eye on workers. **Never block more
than ~60 s in a turn**: you can't hear the user while a call waits.

### In Claude Code

No MCP events there, so poll in rounds: `task_wait` (at most 60 s), handle what
comes back, call again with the returned `cursor`. It returns changed tasks
(`state`, `lastMessage`, `artifacts`) and an `attention` entry when a worker is
stuck (a prompt, a crash, a stalled or unread task). A task with `to: "orchestrator"` is a
worker's message to you, whatever its state (usually `submitted`): handle it.
Answer the user's messages first; post a one-line progress note every few
rounds.

### In opencode: set up automations once, then end your turn

Prefer this to any polling loop. A worker's `task_send` to you is never typed
into your pane; it arrives as a `task.updated` event with `to: "orchestrator"`.
The server filters (`forOrchestrator`) and words the message (`data.prompt`), so
the automations are fixed text. Don't write your own filter script, and don't
pass `states`: a worker's message to you is a new `submitted` task, which
`states` drops. If `tools.opencode.list_mcp_events({ server: "iterm-mcp" })`
fails, poll as in Claude Code.

```js
const args = { projectId: "<id>", forOrchestrator: true }; // omit projectId to cover all
for (const event of ["task.updated", "worker.attention"])
  await tools.automation.create({ name: "<project>: " + event, trigger: { type: "event", server: "iterm-mcp", event, args }, action: { type: "code", code: "return { send: { prompt: input.event.data.prompt } };" } });
// Once per machine, skip if listed (opencode doesn't restart an exited local MCP server): warns once per outage.
await tools.automation.create({ name: "iterm-mcp health", trigger: { type: "every", every: "10 minutes" }, action: { type: "code", code: `try { await tools.opencode.list_mcp_events({ server: "iterm-mcp" }); return { state: {} }; } catch (e) {
  if (input.state && input.state.down) return { state: input.state };
  return { state: { down: true }, send: { prompt: "[iterm-mcp health] iterm-mcp is down, so no events arrive. Reconnect it (/mcps in opencode), then check task_list." } };
}` } });
```

Then tell the user in one line you're watching and free for other requests, and
**end your turn**. When a `[iterm-mcp …]` message arrives, handle it (below),
then end your turn again. When the work is over (or the user says stop), delete
the project's automations with `tools.automation.delete`; keep the health timer
if other projects still use iterm-mcp events.

Teams with a `watcher` member (see `watcher.md`, next to this file) have it
host the mechanical automations and the history; if you are the orchestrator in
opencode, keep one `worker.attention` automation with `labels: ["watcher"]` so a
dead watcher is noticed, and drop your own per-worker ones.

### Handling news

Handle every change in the same turn, by task `state`, then attention `kind`.

- **`input-required` / `auth-required`:** if the design doc or user's
  instructions answer it, `task_reply` and keep watching; else ask the user.
- **`completed`:** note the result and artifacts (`task_get`). The worker stays
  idle until you `task_send` the next task. A member whose "When done" in
  `TEAM.md` says "closes when done" closes by itself after 60 s idle (below), so
  send follow-up work at once.
- **`retired`:** the worker's pane is closed and its worktree removed; the
  branch, PR and how to resume it are in the message. Report it in one line.
  To continue its work, `launch_agents` with `member: "<label>"`.
- **`retire-blocked`:** a finished worker stays open because its work is
  unpushed or uncommitted (the reason says which). `task_send` it to commit and
  push; it retires on its own after. Never push for it.
- **`failed` / `rejected`:** read the reason, then re-send a clearer task,
  reassign, or report to the user. `task_cancel` stops an open task.
- **Next phase for a finished worker:** if the rules change for everyone,
  `set_project_context` first, then `task_send`.
- **A task from a worker to you** (`to: "orchestrator"`, usually `submitted`;
  `task_get` has the message): answer with `task_update` (`state: completed`,
  `message`; `task_reply` is for tasks you sent) if the plan or user
  instructions settle it; don't leave it `submitted`. A project-wide change:
  check with the user, then `set_project_context` and tell workers to re-read
  the team file.
- **`stalled`:** `wait_for_sessions` for a prompt or crash, then `task_reply` to
  ask where it is (the worker is pointed at it); report it if still stalled.
- **`unread`:** the worker has not read the named tasks (`reason`) after two
  pointers or ten minutes: read its pane (see `reference.md`), then `relaunch_agent` if the agent
  is stuck or gone.
- **`approval`:** tell the user in one line per pane which pane (row, column,
  label) and the prompt's first line, e.g. "p2 (row 1, col 0) is asking to run
  `jot -r 1 1 10`; answer it in that pane." Never answer it yourself or wait.
- **`model-unavailable`:** the repo's opencode config disallows the model's
  provider. `relaunch_agent` with an allowed `model` (from `opencode models`
  in that directory) and tell the user which worker and why.
- **Crashed or stopped agent:** `relaunch_agent` if gone, then `task_send` the
  work again.
- **Reason says the pane shows another opencode session:** ask the user to click
  the named tab in that pane.
- **User wants a worker on another model** (now, or "once it's done"):
  `set_agent_model`, with `when: "after-task"` for the latter. It keeps the
  conversation.

After a change, post one short progress line (e.g. "p1 done, p2 working, p3
waiting on your approval"). When every worker is done or waiting on the user,
give the status table and offer to close the finished workers
(`reference.md`: never without the user's yes).

## Giving workers work

All work is a task: `task_send` with `to` (label or array) and `message`;
different messages need separate calls (or `messages`). A message longer than a
few lines: write it to a file with your write tool and pass `messageFile`, so
the text isn't also in your context. Answer questions on tasks you sent with `task_reply`;
follow up on finished work with a new `task_send`. Never use `send_to_sessions`
or `write_to_terminal` for work, and never answer a permission or trust prompt
in a worker's pane.

`send_to_sessions` is for shell panes and free-form chat the user asks for. The
server prefixes each message with `[from orchestrator]` so workers can tell it
from the user's unmarked messages; don't type the marker. If a pane is flagged
`possiblyUnsent` and your text is in the input box, `send_keys` `["Enter"]` and
don't send again.
