# Design: tasks (A2A-shaped) between the orchestrator and iTerm workers

Status: agreed, v1 in progress behind `ITERM_MCP_A2A=1`.
History: first sketched on `claude/gifted-dirac-8z6aye` (HTTP gateway in the
orchestrator's process). Revised after PR #14 (MCP events, event log,
WorkerMonitor, shared opencode server); the differences are listed at the end.

## The idea

Today the orchestrator and the workers talk through the terminal: it types
into a pane (`send_to_sessions`), then reads the screen (`wait_for_sessions`,
`watch_project`, worker events) and works out what happened from the busy
marker and the `STATUS:` line.

Split this into two parts:

- **Control plane (iTerm, unchanged):** opening panes, launching agents,
  showing the work to the user, the user typing into a pane, and a short
  **nudge** line that wakes a turn-based CLI.
- **Data plane (tasks):** assignments, questions, answers, status and results
  as structured tasks with the A2A data model (task states, message history,
  artifacts), stored on disk and reached through `task_*` MCP tools.

Screen reading stays as the **health check** for what a worker can't report
itself: permission prompts, crashes, a model that forgot to update its task.

## Transport: shared files, not an HTTP gateway (v1)

Every iterm-mcp process on the machine (one per Claude Code pane, one shared
by all opencode sessions) already shares `$ITERM_MCP_HOME/projects/<id>/` and
already works out who is calling from the project registry (`Sender.ts`,
`OpencodeCaller.ts` via `ownSessionId()` inside `asCaller`). So the task store
is files in the project folder (see `src/TaskStore.ts` for the exact layout and
types):

- no port, no tokens, no new dependency, nothing to keep alive;
- tasks survive any agent restarting, including the orchestrator;
- identity can't be spoofed: the caller's label comes from its pane, never
  from tool arguments;
- a process-safe lock (`tasks.lock/`, created with `mkdir`) serialises id
  allocation, task writes and event-log appends.

A later phase can serve the same store over A2A JSON-RPC/HTTP for external or
headless agents; the data model is already A2A's.

## Waking a CLI agent: the nudge

Claude Code and opencode only start a turn when text is submitted into the
session, so every task change that the other side must act on also types one
short, fixed-shape line into its pane, through the existing send path
(`SessionIO.send` + `markMessage(senderMarkFor(...))`, which adds the
`[from <label>] ` marker). The first line of the message, cut to 120
characters (`summarize`), keeps the pane readable without expanding tool
results:

| Event | Nudge typed into | Text after the sender marker |
| --- | --- | --- |
| new task | assignee | `T-7: <summary> (task_get "T-7" for the full task)` |
| reply | assignee | `T-7 reply: <summary> (task_get "T-7" for the full text)` |
| cancel | assignee | `T-7 canceled: <reason or "no reason given">. Stop work on it.` |
| assignee sets input-required / auth-required / completed / failed | sender, **only if the sender is a worker** | `T-7 <state>: <summary>` |
| pane went quiet on an open task (monitor) | assignee | `[iterm-mcp] You stopped without updating task T-7. Call task_update for it: working, input-required, completed or failed.` |

The orchestrator's pane is **never** typed into: it learns of changes through
`task_wait` or `task.updated` events, so it is never interrupted mid-turn.

## Tools (only listed when `ITERM_MCP_A2A=1`)

All take an optional `projectId`; when left out it is the project the caller
is a member of (error if none or several). "Caller" is the label resolved from
the caller's pane: `orchestrator` or a member label.

| Tool | Arguments | Who may call | What it does |
| --- | --- | --- | --- |
| `task_send` | `to: string \| string[]` (labels, may include `orchestrator`), `message`, `contextId?` | any member | One task per recipient (state `submitted`), nudges each recipient except the orchestrator. Returns `[{ taskId, to, nudged, error? }]`. Recipients must be agent members of the project; not yourself. |
| `task_get` | `taskId` | sender, assignee, orchestrator | The whole task: state, history, artifacts. |
| `task_update` | `taskId`, `state?` (`working`, `input-required`, `auth-required`, `completed`, `failed`), `message?`, `artifacts?` | assignee only | Updates the task. `input-required`, `completed` and `failed` need a `message` (the question, the one-sentence result, the reason). Nudges the sender if it is a worker. |
| `task_reply` | `taskId`, `message` | sender, orchestrator | Adds the message; if the task was `input-required` or `auth-required` it goes back to `working`. Nudges the assignee. |
| `task_cancel` | `taskId`, `reason?` | sender, orchestrator | State `canceled`, nudges the assignee. |
| `task_wait` | `taskIds?`, `returnWhen: 'any' \| 'all'` (default `any`), `timeoutSeconds` (default 50, max 60), `cursor?` | any member | Returns when a watched task changes state (or, for `all`, when every watched task is terminal or needs input), or on timeout. Watches by default every open task the caller sent or is assigned (orchestrator: every task in the project). Also returns early with `attention` when an assignee of a watched task has a `worker.attention` event (approval prompt, stalled, …), since a worker stuck at a prompt can't update its task. Result is compact: per changed task `{ id, from, to, state, stalled?, lastMessage, artifacts }` (no full history), plus `cursor` (an EventLog cursor) to pass to the next call. |

`retask_agent`, `send_to_sessions` and `wait_for_sessions` keep working; with
A2A on, the skills prefer the task tools for assigning work and collecting
results, and `send_to_sessions` stays for free-form chat and the user's own
requests. `launch_agents` still delivers the first brief; the orchestrator
then uses `task_send` for each piece of work. `ITERM_MCP_A2A` is added to the
environment forwarded to workers (`FORWARDED_ENV`).

## Events and the monitor

- Every create and update appends a `task.updated` event to the project's
  EventLog (`TaskEventData`). `Events.ts` advertises it as an MCP event type
  (filterable by `projectId` and `labels`, matching `from` or `to`), so opencode
  orchestrators wake on it through automations, as they do on `worker.done`.
- `WorkerMonitor` (only the process holding `MonitorLock`), when A2A is on: an
  agent pane that is confirmed idle (two polls, no approval prompt) for 60 s
  while it has a task in `submitted` or `working` that was not updated since
  the pane went idle gets one nudge (`stallNudged: true`). If it is still idle
  and the task still not updated 2 minutes after the nudge, the task gets
  `stalled: true` and the monitor emits `worker.attention` with the new kind
  `stalled` (reason: the task id). Any task update clears both flags.
- The `STATUS:` line stays in the team-file rules as a fallback for v1 and the
  existing `worker.status` / `worker.done` events keep working.

## Visibility: what the user sees

- **Panes:** the nudge carries sender, task id and a one-line summary; the
  worker's `task_update` calls show their arguments; the user's own typing is
  unchanged and creates no task.
- **Team log:** `projects/<id>/a2a-log.md`, one line per change, e.g.
  ```
  12:04:11  orchestrator → p1  T-7 submitted       Add retry to the billing client…
  12:09:52  p1 → orchestrator  T-7 input-required  Backoff cap: 30s or 60s?
  12:10:03  orchestrator → p1  T-7 reply           60s
  12:21:40  p1                 T-7 completed       branch feat/retry, 14 tests pass [branch, test-summary]
  ```
  The fan-out skill offers a shell pane running `tail -f` on it
  (`add_session_to_project` with `kind: "shell"`).

## Team file rules (when A2A is on)

Replaces "Making requests to the orchestrator" in `TEAM.md`:

- Work arrives as `[from X] T-n: …`. Call `task_get`, then
  `task_update(state: "working")` and do it.
- Need a decision: `task_update(state: "input-required", message: <question>)`
  and end your turn; the answer arrives as `[from X] T-n reply: …`.
- Finished: `task_update(state: "completed", message: <one sentence>,
  artifacts: [branch, test summary, file paths])`. Can't do it:
  `state: "failed"` with the reason.
- Need something from the orchestrator or (at a shared interface) a peer:
  `task_send` to them; don't wait idle for it unless it blocks you.
- A message without `T-n` is chat or the user; answer it in your pane.
- Still end each turn with the `STATUS:` line (fallback during rollout).

## Security

- Files only, under the user's `$ITERM_MCP_HOME`.
- The sender is always the caller's registered label; the tools check the
  "who may call" column against it.
- Nudges go through the same send path as today, so they get the same
  paste/submit handling and the same sender marker rules.

## Rollout

1. **v1 (this work):** TaskStore, `task_*` tools, `task.updated` events,
   stalled-task monitor, team-file rules, skills and README, all behind
   `ITERM_MCP_A2A=1`.
2. **Eval:** guess-game with and without A2A: orchestrator tokens, seconds per
   round, missed or stalled turns, and whether someone can follow the team from
   the panes and the log without expanding tool results.
3. **Default on** if it wins; screen watching stays as the health check.
4. **Later:** an A2A JSON-RPC/HTTP endpoint over the same store for external or
   headless agents; MCP push into the session instead of the nudge where a CLI
   supports it.

## What changed from the first sketch

- No HTTP gateway in the orchestrator's process: opencode shares one iterm-mcp
  process across sessions, so per-worker URL/token environment variables never
  reach it, and in Claude Code the gateway would die with the orchestrator.
  Shared files plus the existing caller identity do the same job.
- `a2a_wait` and the team log reuse the EventLog and MCP events from PR #14
  instead of a separate long-poll store.
- Tool names are `task_*` (the wire protocol isn't A2A yet; the data model is).
- The orchestrator is never nudged; workers that send tasks to peers are.
