# Design: tasks (A2A-shaped) between the orchestrator and iTerm workers

Status: agreed. **Partly superseded by [a2a-local.md](a2a-local.md)**: the
flags, the `STATUS:` fallback, the file-based writes by every MCP process and
the custom `mcp-tasks` binding are gone. The data model, the task rules, the
nudge and the team in A2A form below still hold. Sections marked "Superseded"
say what replaced them.
History: first sketched on `claude/gifted-dirac-8z6aye` (HTTP gateway in the
orchestrator's process). Revised after PR #14 (MCP events, event log,
WorkerMonitor, shared opencode server); the differences are listed at the end.

## The idea

> **Superseded in part** by [a2a-local.md](a2a-local.md): the screen protocol
> (`send_to_sessions` for work, the `STATUS:` line, worker.done/worker.status)
> is removed, not kept as a fallback, and there is only one mode.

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

> **Superseded** by [a2a-local.md](a2a-local.md): the daemon is required and
> the only writer of the task store. MCP processes call it as A2A clients (and
> through the executor API) and no longer write task files. The cross-process
> lock stays only as a guard. Identity now comes from per-member bearer tokens.

Every iterm-mcp process on the machine (one per Claude Code pane, one shared
by all opencode sessions) already shares `$ITERM_MCP_HOME/projects/<id>/` and
already works out who is calling from the project registry (`Sender.ts`,
`OpencodeCaller.ts` via `ownSessionId()` inside `asCaller`). So the task store
is files in the project folder (see `src/TaskStore.ts` for the layout and
`src/A2ATypes.ts` for the types):

- no port, no tokens, no new dependency, nothing to keep alive;
- one A2A `Task` per file in `tasks/<taskId>.json`, replaced atomically; the
  human-readable team log is `a2a-log.md` and every change also appends a
  `task.updated` event to the existing `events.jsonl`;
- tasks survive any agent restarting, including the orchestrator;
- identity can't be spoofed: the caller's label comes from its pane, never
  from tool arguments;
- a process-safe lock (`tasks.lock/`, created with `mkdir`) serialises id
  allocation, task writes and event-log appends.

A later phase serves the same store over an A2A protocol binding for remote
agents (see "Conformance and remote agents"); the stored data is already A2A.

## Conformance and remote agents

Goal: iterm-mcp projects become standard A2A agents, so remote or headless A2A
agents can join a project next to pane workers. v1 doesn't open a network
endpoint yet, but everything below it already follows **A2A v1.0.0**:

- **Data model** (`src/A2ATypes.ts`): tasks are stored as A2A `Task` objects:
  `status { state, message, timestamp }`, `history: Message[]`,
  `artifacts: Artifact[]`, content in `Part`s (`text` / `url` / `data` /
  `raw`), camelCase, `TASK_STATE_*` / `ROLE_*` enum strings, ISO 8601 UTC
  timestamps, message and artifact ids as UUIDs, no `kind` fields. Task ids are
  opaque strings: `T-<n>` (counting up per project) for tasks made here, the
  remote agent's own id for a mirrored one. A task's `contextId` is the one
  passed to `task_send`, or a new UUID. Data only iterm-mcp needs (sender and
  assignee labels, pane id, stalled flags; on a message, who wrote it, or
  `system` for the server's own notes) lives in `metadata[TEAM_EXTENSION_URI]`, which
  the spec allows. Roles: the sender side writes `ROLE_USER` messages, the
  assignee `ROLE_AGENT`. A message that comes with a state change is also the
  new `status.message`; `status.timestamp` changes only when the state does.
- **Operations:** each tool is one A2A operation (or the agent side of one),
  with the same rules:

  | Tool | A2A operation | Notes |
  | --- | --- | --- |
  | `task_send` | `SendMessage` without `taskId` (creates a Task) | |
  | `task_reply` | `SendMessage` with `taskId` (multi-turn) | rejected on terminal tasks (`UnsupportedOperationError`) |
  | `task_get` | `GetTask` (`historyLength` supported) | |
  | `task_list` | `ListTasks` | the caller's visible tasks, newest update first, paged |
  | `task_cancel` | `CancelTask` | |
  | `task_wait` | `SubscribeToTask` / `ListTasks` with `statusTimestampAfter` | events come from the EventLog, so a stream can replay them |
  | `task_update` | the agent producing `TaskStatusUpdateEvent` / `TaskArtifactUpdateEvent` | |

  States: the tools accept short names (`working`, `input-required`, …), and
  `toTaskState` / `toShortState` convert. `rejected` is available to the
  assignee for work it won't do.
- **Binding (superseded by a2a-local.md: Agent Cards list only the JSONRPC
  interface, and the assignee side is the executor API):** the tools together are a custom A2A protocol binding, identified
  by `MCP_TASKS_BINDING_URI`, as A2A sections 5.8 and 12 allow. Every member's
  Agent Card lists it as its interface. Streaming, push notifications and the
  extended card are declared unsupported in the card's `capabilities`, and
  `task_wait` stands in for `SubscribeToTask`. The binding is specified in
  [a2a-binding.md](a2a-binding.md): identifier and URL form, operations, data
  types, errors, service parameters, the nudge, and who may call what.
- **Errors:** store and tool errors use A2A's names (`TaskNotFoundError`,
  `TaskNotCancelableError`, `UnsupportedOperationError`) in their messages, so
  the binding can map them to JSON-RPC codes. The store itself refuses any
  change to a terminal task (`completed`, `failed`, `canceled`, `rejected`),
  except the monitor's stalled flags; the tools report that as
  `TaskNotCancelableError` for `task_cancel` and `UnsupportedOperationError`
  for the others.

### The team in A2A form

The team is described with A2A objects, always (not only with
`ITERM_MCP_A2A=1`), and `TEAM.md` is rendered from them. Under
`$ITERM_MCP_HOME/projects/<id>/`:

- `agents/<label>/agent-card.json`: an A2A `AgentCard` (`src/A2ATypes.ts`) for
  every member, the orchestrator included:
  - `name`: the label; `description`: the role (the orchestrator's fixed role
    text); `version`: iterm-mcp's package version;
  - `supportedInterfaces`: `[{ url: memberInterfaceUrl(projectId, label),
    protocolBinding: MCP_TASKS_BINDING_URI, protocolVersion: "1.0" }]`;
  - `capabilities`: `{ streaming: false, pushNotifications: false,
    extendedAgentCard: false, extensions: [{ uri: TEAM_EXTENSION_URI,
    description, required: false, params: { projectId, member: "orchestrator" |
    "worker" } }] }`;
  - `defaultInputModes` / `defaultOutputModes`: `["text/plain",
    "application/json"]`;
  - `skills`: from the optional `skills` given at launch
    (`launch_agent(s)` / `relaunch_agent`: `[{ id?, name, description, tags?,
    examples? }]`), else one skill `{ id: label, name: label, description: role,
    tags: [projectId, "worker"] }` (orchestrator: tags `[projectId,
    "orchestrator"]`). `tags` is never empty.
  - No pane ids, paths or other local data: those stay in `projects.json`.
- `context.json`: the shared context as an A2A `Message`: a new UUID
  `messageId` whenever it changes, `contextId` = the project's `contextId`,
  `role: ROLE_USER`, `extensions: [TEAM_EXTENSION_URI]`, and `parts`:
  1. `{ text: <context markdown>, mediaType: "text/markdown" }` (omitted when
     there is no context yet: then the data part is the only part);
  2. `{ data: { project: { id, name, description?, designDoc? }, members:
     [{ label, role, card: "agents/<label>/agent-card.json" }] }, mediaType:
     "application/json" }`.
- Every project has a `contextId` (UUID, set at `create_project`, backfilled for
  older projects). `task_send` uses it as the default `contextId`.
- Cards and `context.json` are rewritten (atomically) whenever the team file is,
  and a removed member's card folder is deleted.
- `TEAM.md` is rendered from the cards and `context.json` plus the local data
  (pane, working directory). Its roster table adds a Skills column, and a short
  "A2A" section gives the paths of `context.json` and the cards and says they
  are the machine-readable form.

Every `Message` iterm-mcp writes lists `TEAM_EXTENSION_URI` in `extensions`, and
iterm-mcp's own fields are under `metadata[TEAM_EXTENSION_URI]`.

**Phase 2: A2A binding (done, see [a2a-phase2.md](a2a-phase2.md); the daemon
is now required and per machine, not per project, see
[a2a-local.md](a2a-local.md)):**

1. A per-project daemon (started by `create_project` when A2A is on, state in
   the project folder) serves the JSON-RPC binding over HTTP, with SSE for
   `SendStreamingMessage` / `SubscribeToTask`: one endpoint per member,
   `/p/<projectId>/agents/<label>/`, and an Agent Card per member at
   `.well-known/agent-card.json` built from the roster (label, role, skills),
   with `supportedInterfaces` and a bearer security scheme. Loopback by default;
   binding to other interfaces needs explicit configuration and TLS in front.
2. **Remote members as assignees:** `add_session_to_project` (or a new
   `add_remote_agent`) registers a remote member by Agent Card URL and
   credentials. `task_send` to it runs `SendMessage` as an A2A client, mirrors
   the returned Task into the store under its remote id, and follows it
   (stream, push notifications, or polling) to append `task.updated` events, so
   `task_wait` and the events behave the same as for panes. No nudge.
3. **Remote agents as senders:** a remote client authenticated with a project
   token can `SendMessage` to a pane member's endpoint; the daemon creates the
   task (sender label from the token, never from the request) and nudges the
   pane as usual.
4. Conformance tests against the official JSON schema / a reference SDK
   client (`@a2a-js/sdk` in dev dependencies only, pinned to a version
   released at least 3 days before install).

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
| assignee sets input-required / auth-required / completed / failed / rejected | sender, **only if the sender is a worker** | `T-7 <state>: <summary>` |
| pane went quiet on an open task (monitor) | assignee | `[iterm-mcp] You stopped without updating task T-7. Call task_update for it: working, input-required, completed or failed.` |

The orchestrator's pane is **never** typed into: it learns of changes through
`task_wait` or `task.updated` events, so it is never interrupted mid-turn.

## Tools (now always listed; the flag is removed, see a2a-local.md)

The same tools, as a protocol binding with examples, errors and data types:
[a2a-binding.md](a2a-binding.md).

All take an optional `projectId`; when left out it is the project the caller
is a member of (error if none or several). "Caller" is the label resolved from
the caller's pane: `orchestrator` or a member label.

| Tool | Arguments | Who may call | What it does |
| --- | --- | --- | --- |
| `task_send` | `to: string \| string[]` (labels, may include `orchestrator`), `message`, `contextId?` | any member | One task per recipient (state `submitted`), nudges each recipient except the orchestrator. Returns `[{ taskId, to, nudged, error? }]`. Recipients must be agent members of the project; not yourself. |
| `task_get` | `taskId` | sender, assignee, orchestrator | The whole task: state, history, artifacts. |
| `task_list` | `contextId?`, `state?`, `from?`, `to?`, `statusTimestampAfter?`, `pageSize` (default 50, 1 to 100), `pageToken?`, `historyLength?`, `includeArtifacts` (default false) | any member | A2A `ListTasks`: `{ tasks, nextPageToken, pageSize, totalSize }`, newest update first, `nextPageToken` is `""` on the last page. The orchestrator sees every task; others see the tasks they sent or were assigned. Tasks have the same form as in `task_get`; `artifacts` is left out unless `includeArtifacts` is true. |
| `task_update` | `taskId`, `state?` (`working`, `input-required`, `auth-required`, `completed`, `failed`, `rejected`), `message?`, `artifacts?` (each `{ name, description?, text? \| url? \| data? }`, turned into an A2A Artifact with one Part) | assignee only | Updates the task. `input-required`, `completed`, `failed` and `rejected` need a `message` (the question, the one-sentence result, the reason). Nudges the sender if it is a worker. |
| `task_reply` | `taskId`, `message` | sender, orchestrator | Adds the message; if the task was `input-required` or `auth-required` it goes back to `working`. Nudges the assignee. |
| `task_cancel` | `taskId`, `reason?` | sender, orchestrator | State `canceled`, nudges the assignee. |
| `task_wait` | `taskIds?`, `returnWhen: 'any' \| 'all'` (default `any`), `timeoutSeconds` (default 50, max 60), `cursor?` | any member | Returns when a watched task changes state (or, for `all`, when every watched task is terminal or needs input), or on timeout. Watches by default every open task the caller sent or is assigned (orchestrator: every task in the project). Also returns early with `attention` when an assignee of a watched task has a `worker.attention` event (approval prompt, stalled, …), since a worker stuck at a prompt can't update its task. Result is compact: per changed task `{ id, from, to, state, stalled?, lastMessage, artifacts }` (no full history), plus `cursor` (an EventLog cursor) to pass to the next call. |

**Superseded:** `send_to_sessions` is only for shell panes and free-form chat,
never for work, and `retask_agent` becomes a `task_send` of the new brief
(a2a-local.md). `launch_agents` still delivers the first brief; the
orchestrator then uses `task_send` for each piece of work.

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
  `stalled: true` (in `metadata[TEAM_EXTENSION_URI]`; not an A2A state) and the
  monitor emits `worker.attention` with the new kind `stalled` (reason: the
  task id). Any task update clears both flags.
- **Superseded:** the `STATUS:` line and the `worker.status` / `worker.done`
  events are removed (a2a-local.md). `task.updated` and `worker.attention`
  stay, and the monitor runs in the daemon.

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

## Team file rules (superseded: a2a-local.md, one set of rules)

The team file now has only the task rules below, without the `STATUS:` line,
the `REQUEST:` protocol or the flag-off variants. `send_to_sessions` is only
for shell panes and free-form chat. The text that follows is the first version.

Replaces "Making requests to the orchestrator" in `TEAM.md` with a "Tasks"
section (`renderTeamFile` in `src/ProjectStore.ts`). "Who is talking to you"
also says that a message carrying a task id (`T-n`) is a task and one without
is chat, and that peers at a shared interface get a `task_send` instead of a
typed message. The rules:

- Work arrives as `[from X] T-n: …`. Call `task_get`, then
  `task_update(state: "working")` and do it.
- Need a decision: `task_update(state: "input-required", message: <question>)`
  and end your turn; the answer arrives as `[from X] T-n reply: …`.
- Finished: `task_update(state: "completed", message: <one sentence>,
  artifacts: [branch, test summary, file paths])`. Can't do it:
  `state: "failed"` with the reason.
- Need something from the orchestrator (blocked, or a change that could
  affect the whole project: ask first) or, at a shared interface, a peer:
  `task_send` to them; don't wait idle for it unless it blocks you. Without
  an orchestrator session, anything but a peer request goes in the `STATUS:`
  line.
- A message without `T-n` is chat or the user; answer it in your pane.
- Still end each turn with the `STATUS:` line (fallback during rollout).

## Security

- Files only, under the user's `$ITERM_MCP_HOME`.
- The sender is always the caller's registered label; the tools check the
  "who may call" column against it.
- Nudges go through the same send path as today, so they get the same
  paste/submit handling and the same sender marker rules.

## Rollout

(Done: A2A is now the only mode, see a2a-local.md.)

1. **v1 (this work):** TaskStore, `task_*` tools, `task.updated` events,
   stalled-task monitor, team-file rules, skills and README, all behind
   `ITERM_MCP_A2A=1`.
2. **Eval:** guess-game with and without A2A: orchestrator tokens, seconds per
   round, missed or stalled turns, and whether someone can follow the team from
   the panes and the log without expanding tool results.
3. **Default on** if it wins; screen watching stays as the health check.
4. **Phase 2:** the A2A binding and remote members ("Conformance and remote
   agents"). **Later:** MCP push into the session instead of the nudge where a
   CLI supports it.

## What changed from the first sketch

- No HTTP gateway in the orchestrator's process: opencode shares one iterm-mcp
  process across sessions, so per-worker URL/token environment variables never
  reach it, and in Claude Code the gateway would die with the orchestrator.
  Shared files plus the existing caller identity do the same job.
- `a2a_wait` and the team log reuse the EventLog and MCP events from PR #14
  instead of a separate long-poll store.
- Tool names are `task_*`; each maps to an A2A operation, and the stored data
  is A2A v1.0, so the HTTP binding in phase 2 is a thin layer.
- The orchestrator is never nudged; workers that send tasks to peers are.
