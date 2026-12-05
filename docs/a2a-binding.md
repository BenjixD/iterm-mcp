# The mcp-tasks protocol binding

A custom A2A protocol binding (A2A v1.0.0, sections 5.8 and 12:
https://a2a-protocol.org/v1.0.0/specification) that carries the A2A operations
over MCP tool calls to iterm-mcp's `task_*` tools. This is its specification.
Background and design: [a2a-design.md](a2a-design.md). Types: `src/A2ATypes.ts`.
Tools: `src/TaskTools.ts`. Storage: `src/TaskStore.ts`.

Key words (MUST, SHOULD, MAY) are used as in the A2A specification.

## Identifier and interface URL

- Binding identifier (`protocolBinding` in an Agent Card's
  `supportedInterfaces`): `MCP_TASKS_BINDING_URI`, i.e.
  `https://github.com/BenjixD/iterm-mcp/a2a/bindings/mcp-tasks/v1`.
  A breaking change gets a new URI (`…/v2`).
- Interface URL: `memberInterfaceUrl(projectId, label)`, i.e.
  `iterm-mcp://<projectId>/agents/<label>`, both parts percent-encoded
  (`encodeURIComponent`). Example: `iterm-mcp://a2a-team-format/agents/p1`.
  The URL names one member of one project (the orchestrator is the member
  `orchestrator`). It is an identifier, not a network address: nothing listens
  on it. The client is an MCP client of the iterm-mcp server running on the
  same machine, and sends the member's label as `to` in `task_send`. The
  `projectId` part is passed as the `projectId` argument, or left out when the
  caller belongs to one project only.
- `protocolVersion` is `"1.0"`.
- Every member's Agent Card (`projects/<id>/agents/<label>/agent-card.json`)
  lists this one interface. There is no `tenant`.
- The binding is only available when the server runs with `ITERM_MCP_A2A=1`
  (the tools are not listed otherwise).

## Operations

Every A2A core operation (section 3) is either implemented by a tool, or
declared unsupported through the Agent Card's `capabilities`, which the cards
set to `streaming: false`, `pushNotifications: false`, `extendedAgentCard:
false`.

| A2A operation | Tool | Notes |
| --- | --- | --- |
| `SendMessage` without `taskId` | `task_send` | Creates a task per recipient. `to` is one label or a list: the list is a binding extension (fan-out). The message is plain text. `contextId` defaults to the project's `contextId`. Always non-blocking: it returns when the tasks exist, and the recipient is nudged. `SendMessageConfiguration` (`blocking`, `acceptedOutputModes`, `historyLength`, `pushNotificationConfig`) is not accepted. |
| `SendMessage` with `taskId` | `task_reply` | Adds a message to the task. A task in `input-required` or `auth-required` goes back to `working`. Rejected on a finished task with `UnsupportedOperationError`. |
| `SendStreamingMessage` | none | Unsupported (`capabilities.streaming` is false). Use `task_send` and `task_wait`. |
| `GetTask` | `task_get` | `historyLength` is supported (the last N messages; 0 for none). |
| `ListTasks` | `task_list` | All the A2A filters. See below. |
| `CancelTask` | `task_cancel` | `TaskNotCancelableError` on a finished task. |
| `SubscribeToTask` | `task_wait` | Long-poll with a cursor instead of a stream. See below. |
| `CreateTaskPushNotificationConfig`, `GetTaskPushNotificationConfig`, `ListTaskPushNotificationConfigs`, `DeleteTaskPushNotificationConfig` | none | Unsupported (`capabilities.pushNotifications` is false). A client MUST NOT call them; a request for one is answered as `PushNotificationNotSupportedError`. |
| `GetExtendedAgentCard` | none | Unsupported (`capabilities.extendedAgentCard` is false). A request for it is answered as `UnsupportedOperationError`. The card is read from the project folder. |

The agent side has one more tool that A2A leaves to the implementation:
`task_update` is how the assignee produces what a stream would carry
(`TaskStatusUpdateEvent` and `TaskArtifactUpdateEvent`): it sets the state,
adds a message, attaches artifacts. Those changes reach other members as
`task.updated` events (see "task_wait" below).

### task_list (ListTasks)

Arguments, all optional:

| Argument | A2A field | Meaning |
| --- | --- | --- |
| `contextId` | `contextId` | Only tasks in this context. |
| `state` | `status` | Only tasks in this state, as a short name (see "Data types"). |
| `from`, `to` | | Binding extension: only tasks sent by / assigned to this label. |
| `statusTimestampAfter` | `statusTimestampAfter` | ISO 8601. Only tasks whose `status.timestamp` is at or after it. |
| `pageSize` | `pageSize` | A whole number from 1 to 100. Default 50. |
| `pageToken` | `pageToken` | The `nextPageToken` of the previous page. |
| `historyLength` | `historyLength` | The last N messages of each task; 0 for none. Default: all. |
| `includeArtifacts` | `includeArtifacts` | Default false. When false, the `artifacts` field is left out of every task, not empty. |
| `projectId` | | As for every task tool. |

Result: `{ tasks, nextPageToken, pageSize, totalSize }`. Tasks are ordered by
last update, newest first. `nextPageToken` is always there, `""` on the last
page. `totalSize` counts the tasks that match the filters and that the caller
may see, before paging. `pageSize` is the size used.

A page token is opaque. It holds the position after the last task of the page
and that task's id, so a page that was read while tasks were created or updated
does not repeat tasks that moved down; a task that was updated after it was
listed can show up again at the top of a new first page. Pass the same filters
with the token.

### task_wait (stands in for SubscribeToTask)

There is no stream (`streaming` is false), so `SubscribeToTask` is a long-poll
with a cursor:

- `task_wait({ taskIds: ["T-7"], timeoutSeconds, cursor })` waits up to
  `timeoutSeconds` (default 50, at most 60) for a change by someone else to
  the task, polling the project's event log about once a second.
- Every create and update appends a `task.updated` event to
  `events.jsonl`, with a sequence number. The event is the stream event: its
  data has the new `status` (`TaskStatusUpdateEvent.status`), the ids of added
  artifacts, `by` (who changed it) and a summary.
- The result is `{ changed, attention?, pending?, timedOut?, cursor }`.
  `changed` holds the tasks that changed, in compact form
  (`{ id, from, to, state, stalled?, lastMessage, artifacts }`, no history;
  `task_get` gives the whole task). `cursor` marks the last event seen. Pass it
  to the next call and no event is missed or repeated, including events that
  happened between two calls (the same ordering guarantee a stream gives).
  Without a cursor, the wait starts after the caller's own last change.
- Differences from `SubscribeToTask`: it returns after one change or the
  timeout and must be called again; it may watch several tasks, or by default
  every open task the caller sent or was assigned (the orchestrator: all);
  `returnWhen: "all"` waits until every watched task is finished or needs
  input; a finished task is not an error: the first call returns its state, so
  there is no `UnsupportedOperationError` for subscribing to a terminal task.
  It also returns `attention` early when an assignee needs someone (a
  permission prompt, a stalled task), which an A2A stream does not carry.

## Data types

- **Fields:** camelCase JSON, as in A2A section 5.5. The files in
  `tasks/<id>.json` are A2A `Task` objects exactly (no `kind` fields).
- **Enumerations:** stored and in A2A form as ProtoJSON strings
  (`TASK_STATE_WORKING`, `ROLE_AGENT`). The tools take and show states by short
  name: `submitted`, `working`, `input-required`, `auth-required`,
  `completed`, `failed`, `canceled`, `rejected` (`TASK_STATE_` removed,
  lower case, `_` as `-`). Roles are not shown by the tools (the sender side
  writes `ROLE_USER`, the assignee `ROLE_AGENT`); `from` on a message is who
  wrote it.
- **Timestamps:** ISO 8601 in UTC with `Z` and milliseconds, e.g.
  `2026-12-05T10:30:00.000Z` (A2A 5.6.1), in the files, in results and in
  `statusTimestampAfter`.
- **Parts:** one of `text`, `raw`, `url`, `data`, plus optional `filename`,
  `mediaType`, `metadata`. `raw` is **base64** text. The tools write text
  messages and text, url or data artifacts; a `raw` part (from a remote A2A
  agent) is shown as is, base64, in `task_get` and `task_list` artifacts and
  messages. Message text is the text parts joined with newlines.
- **Task in results.** `task_get` and `task_list` return a view of the A2A
  `Task`, with the same information in fewer fields:

  | View field | A2A field |
  | --- | --- |
  | `id`, `contextId` | `id`, `contextId` |
  | `state` | `status.state` (short name) |
  | `updatedAt` | `status.timestamp` |
  | `createdAt`, `from`, `to`, `stalled?` | `metadata[TEAM_EXTENSION_URI]` of the task |
  | `history[]` `{ from, text, parts? }` | `history[]`: `from` is `metadata[TEAM_EXTENSION_URI].from` of the message, `text` the text parts, `parts` the others |
  | `artifacts[]` `{ artifactId, name, description?, parts }` | `artifacts[]` |

  The view leaves out `messageId`, `referenceTaskIds`, `status.message` (it is
  the last history entry that came with a state change) and the pane id. The
  whole A2A `Task` is `projects/<id>/tasks/<taskId>.json`.
- **Ids:** task ids are opaque strings (`T-<n>` for tasks made here). Message
  and artifact ids are UUIDs. `contextId` is the project's `contextId` unless
  `task_send` is given another.

## Errors

A failed call is an MCP tool error whose message starts with the A2A error
name and a colon, followed by a human-readable reason, e.g.
`TaskNotFoundError: no task T-9 in project team.` A client maps on the prefix.
The binding has no numeric codes.

| A2A error | In this binding |
| --- | --- |
| `TaskNotFoundError` | `task_get`, `task_reply`, `task_update`, `task_cancel`, `task_wait`: no such task in the project. |
| `TaskNotCancelableError` | `task_cancel` on a task that is already `completed`, `failed`, `canceled` or `rejected`. |
| `UnsupportedOperationError` | `task_update` or `task_reply` on a finished task (a finished task can't be changed), and a request for an operation the card declares unsupported (extended card). |
| `PushNotificationNotSupportedError` | A request for a push notification operation. |
| `ContentTypeNotSupportedError` | Not raised: the tools take text, url and JSON data. |
| `InvalidAgentResponseError`, `ExtendedAgentCardNotConfiguredError`, `ExtensionSupportRequiredError`, `VersionNotSupportedError` | Not raised: there is no remote agent in the call path, the extended card is declared unsupported, the team extension is optional, and the version is fixed. |

Other failures have no A2A name: bad arguments (`pageSize must be a whole
number from 1 to 100`, `Invalid pageToken: …`, `message is required`),
authorization (`Not allowed: only the assignee (p1) can update T-7.`) and
caller problems (`Your pane (…) is not a member of project …`). The store
refuses any change to a finished task, so a race with another process gets the
same error as a late call.

## Service parameters and extensions

- **Service parameters** (A2A 3.2.6, 12.3) are not transmitted: an MCP tool
  call has no headers, and none is defined. `A2A-Version` is fixed by the
  interface (`protocolVersion: "1.0"`). `A2A-Extensions` is not sent: the
  server applies the team extension itself. No tool argument is reserved for
  service parameters (`projectId` selects the project, as a `tenant` would).
- **Caller identity** is the member whose pane the call comes from, found from
  the pane id the server resolves for the call. It is never an argument; a
  `from` or `label` argument is ignored.
- **Extension** `TEAM_EXTENSION_URI`
  (`https://github.com/BenjixD/iterm-mcp/a2a/extensions/team/v1`, not required):
  declared in every Agent Card's `capabilities.extensions` with
  `params: { projectId, member: "orchestrator" | "worker" }`; listed in the
  `extensions` of every `Message` the store writes; and the key under which
  iterm-mcp's own fields are kept:
  - `task.metadata[TEAM_EXTENSION_URI]`: `projectId`; `from` (sender's label);
    `to` (assignee's label); `toSessionId?` (the assignee's pane, absent for a
    remote member); `createdAt`; `stalled?` and `stallNudged?` (set by the
    monitor, cleared by any update).
  - `message.metadata[TEAM_EXTENSION_URI]`: `from`, the writer's label, or
    `system` for the server's own notes.

## The nudge

Claude Code and opencode only start a turn when text is submitted, so a change
the other side must act on also types one short line into its pane, marked
`[from <label>]`. It is part of the binding's behavior, not of the result: the
tool results say whether it happened (`nudged`, `error?`, `warning?`).

| Change | Nudge to | Text after the marker |
| --- | --- | --- |
| `task_send` | assignee | `T-7: <summary> (task_get "T-7" for the full task)` |
| `task_reply` | assignee | `T-7 reply: <summary> (task_get "T-7" for the full text)` |
| `task_cancel` | assignee | `T-7 canceled: <reason or "no reason given">. Stop work on it.` |
| `task_update` to `input-required`, `auth-required`, `completed`, `failed`, `rejected` | sender, only if it is a worker | `T-7 <state>: <summary>` |
| monitor: the pane went quiet on an open task | assignee | `[iterm-mcp] You stopped without updating task T-7. Call task_update …` |

The summary is the first line of the message, cut to 120 characters. The
orchestrator's pane and a member without a pane (a remote one) are never
nudged: they use `task_wait`. A failed nudge never undoes the change.

## Who may call what

The caller is a member of the project: `orchestrator` or a label.

| Tool | Caller |
| --- | --- |
| `task_send` | any member; to an agent member, not itself, not a shell pane |
| `task_get` | the sender, the assignee, the orchestrator |
| `task_list` | any member: the orchestrator sees every task, others the tasks they sent or were assigned (filters only narrow that) |
| `task_wait` | any member; same visibility as `task_list` |
| `task_update` | the assignee only |
| `task_reply` | the sender, the orchestrator |
| `task_cancel` | the sender, the orchestrator |

## Examples

Results are JSON in the text content of the MCP result. Shown with the
orchestrator as the caller, in project `a2a-team-format` whose `contextId` is
`6f1c1d0e-7d0c-4a52-9a54-0e4f7d1a2b11`.

### task_send (SendMessage)

Request:

```json
{
  "name": "task_send",
  "arguments": {
    "to": "p1",
    "message": "Add retry to the billing client. Done = 14 tests pass."
  }
}
```

Result: one entry per recipient. `taskId` is the created task.

```json
[{ "taskId": "T-7", "to": "p1", "nudged": true }]
```

p1's pane receives
`[from orchestrator] T-7: Add retry to the billing client. Done = 14 tests pass. (task_get "T-7" for the full task)`.
The stored task has `contextId: "6f1c1d0e-…"`, `status.state:
"TASK_STATE_SUBMITTED"`, and `history[0]` is the message with `role:
"ROLE_USER"`, `extensions: ["https://github.com/BenjixD/iterm-mcp/a2a/extensions/team/v1"]`
and `metadata` `{ "https://github.com/BenjixD/iterm-mcp/a2a/extensions/team/v1": { "from": "orchestrator" } }`.

A recipient that can't get the task gives `{ "to": "ghost", "nudged": false,
"error": "ghost is not a member of project a2a-team-format." }` in its place.

### task_get (GetTask)

p1 has since asked a question. Request:

```json
{ "name": "task_get", "arguments": { "taskId": "T-7", "historyLength": 2 } }
```

Result:

```json
{
  "id": "T-7",
  "contextId": "6f1c1d0e-7d0c-4a52-9a54-0e4f7d1a2b11",
  "from": "orchestrator",
  "to": "p1",
  "state": "input-required",
  "createdAt": "2026-12-05T10:30:00.000Z",
  "updatedAt": "2026-12-05T10:41:12.508Z",
  "history": [
    { "from": "p1", "text": "Starting with the HTTP client." },
    { "from": "p1", "text": "Backoff cap: 30s or 60s?" }
  ],
  "artifacts": []
}
```

An unknown id fails with `TaskNotFoundError: no task T-99 in project
a2a-team-format.`; a member that is neither the sender nor the assignee gets
`Not allowed: T-7 is between orchestrator and p1; only they and the
orchestrator may read it.`

### task_list (ListTasks)

Request: the tasks waiting on someone, one per page, with only the last
message of each.

```json
{
  "name": "task_list",
  "arguments": {
    "state": "input-required",
    "pageSize": 1,
    "historyLength": 1
  }
}
```

Result:

```json
{
  "tasks": [
    {
      "id": "T-7",
      "contextId": "6f1c1d0e-7d0c-4a52-9a54-0e4f7d1a2b11",
      "from": "orchestrator",
      "to": "p1",
      "state": "input-required",
      "createdAt": "2026-12-05T10:30:00.000Z",
      "updatedAt": "2026-12-05T10:41:12.508Z",
      "history": [{ "from": "p1", "text": "Backoff cap: 30s or 60s?" }]
    }
  ],
  "nextPageToken": "eyJvIjoxLCJpZCI6IlQtNyJ9",
  "pageSize": 1,
  "totalSize": 2
}
```

There is no `artifacts` field because `includeArtifacts` was not set. The
next page is the same request plus `"pageToken": "eyJvIjoxLCJpZCI6IlQtNyJ9"`;
its result has `"nextPageToken": ""`.
