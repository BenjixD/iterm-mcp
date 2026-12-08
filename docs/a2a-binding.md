# The executor API

How an agent hosted by the iterm-mcp daemon reads its tasks, updates them and
waits for news. Everything else a member does is standard A2A (JSON-RPC 2.0,
https://a2a-protocol.org/v1.0.0/specification): sending, replying, cancelling,
reading and listing tasks it sent, following them. A2A defines client ↔ agent
and leaves out how an agent implementation reports to the server that hosts it
(the SDKs call it an agent executor). Pane workers are agents hosted by the
daemon, so the assignee side goes through this small API.

Design and background: [a2a-local.md](a2a-local.md) and
[a2a-phase2.md](a2a-phase2.md). Code: `src/a2a/executor.ts` (methods),
`src/a2a/TaskService.ts` (the rules), `src/a2a/server.ts` (HTTP and auth).
Types: `Executor*` in `src/a2a/contracts.ts` and `src/A2ATypes.ts`. Storage:
`src/TaskStore.ts`.

Key words (MUST, SHOULD, MAY) are used as in the A2A specification.

## Endpoint and authentication

- URL: `POST http://127.0.0.1:<port>/_agent/p/<projectId>/<label>/`
  (`memberExecutorUrl(port, projectId, label)`), both parts percent-encoded.
  The port is in `$ITERM_MCP_HOME/a2a/daemon.json`. The orchestrator is the
  member `orchestrator`. The daemon listens on loopback only.
- Protocol: JSON-RPC 2.0, `Content-Type: application/json`, one request per
  call (no batches), `id` a string or a number. The answer is
  `{ "jsonrpc": "2.0", "id", "result" }` or `{ "jsonrpc": "2.0", "id", "error" }`
  with HTTP 200.
- `Authorization: Bearer <member token>`. The token is the one minted for the
  member when it joined the project (`src/a2a/members.ts`), and it MUST belong
  to `<label>`: the caller is `<label>`, nothing in the arguments can change
  that. Only the sha256 of a token is stored, in
  `projects/<id>/a2a/tokens.json`.

| HTTP status | When |
| --- | --- |
| 401, `WWW-Authenticate: Bearer` | No token, an unknown or revoked token, an unknown project, or a `<label>` that is not on the roster. |
| 403 | A valid token of another member of the project. |
| 405 | Not POST. |
| 415 | Not a JSON content type (`ContentTypeNotSupportedError` in the body). |
| 413 | Body over 1 MiB. |

- `A2A-Version`: `1.0` or missing; any other value is
  `VersionNotSupportedError`.
- Remote members (`kind: "remote"`) with a token may use their endpoint too.
  They are callers like any other member and see only what the rules below
  allow.

## Methods

| Method | Caller | Result |
| --- | --- | --- |
| `agent/getTask` | the assignee, the sender, the orchestrator | the task view |
| `agent/listTasks` | any member | a page of task views |
| `agent/updateTask` | the assignee | `{ taskId, state, nudged, error?, warning? }` |
| `agent/wait` | any member | `{ changed, attention?, pending?, timedOut?, truncated?, cursor }` |

Unknown methods are `-32601`. The daemon is the only writer of tasks: these
calls are how an agent changes its tasks, and the daemon appends a
`task.updated` event for every change.

### agent/getTask

Params: `{ id, historyLength? }`. `historyLength` is a whole number, 0 or
more: the last N messages, 0 for none. Default: all.

Result: the task view (see "The task view").

### agent/listTasks

Params, all optional:

| Param | A2A field | Meaning |
| --- | --- | --- |
| `contextId` | `contextId` | Only tasks in this context. |
| `state` | `status` | Only tasks in this state, as a short name (see "Data types"). |
| `from`, `to` | | Only tasks sent by / assigned to this label. |
| `statusTimestampAfter` | `statusTimestampAfter` | ISO 8601. Only tasks whose `status.timestamp` is at or after it. |
| `pageSize` | `pageSize` | A whole number from 1 to 100. Default 50. |
| `pageToken` | `pageToken` | The `nextPageToken` of the previous page. |
| `historyLength` | `historyLength` | The last N messages of each task; 0 for none. Default: all. |
| `includeArtifacts` | `includeArtifacts` | Default false. When false, the `artifacts` field is left out of every task, not empty. |

Result: `{ tasks, nextPageToken, pageSize, totalSize }`. The tasks are the ones
the caller sent or was assigned (the orchestrator: every task of the project),
narrowed by the filters, newest update first. `nextPageToken` is always there,
`""` on the last page. `totalSize` counts the matching tasks the caller may
see, before paging. `pageSize` is the size used.

A page token is opaque. It holds the position after the last task of the page
and that task's id, so a page read while tasks were created or updated does not
repeat tasks that moved down; a task that was updated after it was listed can
show up again at the top of a new first page. Pass the same filters with the
token.

### agent/updateTask

Params: `{ id, state?, message?, artifacts? }`. At least one of the three is
needed.

- `state`: `working`, `input-required`, `auth-required`, `completed`, `failed`
  or `rejected`. The states `input-required`, `auth-required`, `completed`,
  `failed` and `rejected` need a `message`: the question, the one-sentence
  result, the reason.
- `message`: text added to the task's history.
- `artifacts`: `[{ name, description?, text? | url? | data? }]`. Each needs a
  `name` and exactly one of `text`, `url`, `data`, and becomes an A2A Artifact
  with one Part.

Only the assignee may update, and only a task that is not finished.

Result: `{ taskId, state, nudged, error?, warning? }`. `state` is the new
state. `nudged` says whether the sender was typed a line (see "The nudge");
`error` and `warning` report a nudge that failed or may be unsent. A failed
nudge never undoes the change.

### agent/wait

Params, all optional: `{ taskIds?, returnWhen?, timeoutSeconds?, cursor? }`.

- `taskIds`: watch only these tasks (the caller must be allowed to read each).
  Default: every open task the caller sent or was assigned (the orchestrator:
  all).
- `returnWhen`: `"any"` (default) returns after the first change;
  `"all"` waits until every watched task is finished or needs input
  (`input-required`, `auth-required`).
- `timeoutSeconds`: default 50, at most 60. The request is held open that long.
  If the client hangs up, the wait ends.
- `cursor`: the `cursor` of a previous result.

The wait polls the project's event log about once a second. Every create and
update appends a `task.updated` event with a sequence number: the same changes
an A2A stream would carry. It returns when someone else changes a watched task
(the caller's own changes are ignored).

Result: `{ changed, attention?, pending?, timedOut?, truncated?, cursor }`.

- `changed`: the tasks that changed, oldest change first, in compact form
  `{ id, from, to, state, stalled?, lastMessage, artifacts }`. No history;
  `agent/getTask` gives the whole task. `artifacts` is `[{ name, value? }]`,
  with `value` the first part cut to 200 characters; `lastMessage` is cut to
  400.
- `cursor`: marks the last event seen. Pass it to the next call and no event
  is missed or repeated, including events between two calls. Without a cursor,
  the wait starts after the caller's own last change, so news that came in
  since is not missed.
- `timedOut: true`: the time ran out with no change.
- `pending`: with `taskIds` or `returnWhen: "all"`, the watched tasks that are
  still open and did not change.
- `attention`: `[{ label, kind, reason?, tasks }]`, returned early when the
  assignee of a watched open task needs someone (a permission prompt, a model
  that is unavailable, a stalled task). `tasks` are the watched tasks assigned
  to `label`.
- `truncated: true`: the cursor is older than the oldest kept event or was not
  one the daemon made, so events may be missing.
- A finished task is not an error: the first call with `taskIds` returns the
  state of tasks that are already settled.
- `returnWhen: "all"` with nothing open returns at once:
  `{ changed: [], message: "No open tasks to wait for.", cursor }`.

## The task view

`agent/getTask` and `agent/listTasks` return a view of the A2A `Task` with the
same information in fewer fields:

| View field | A2A field |
| --- | --- |
| `id`, `contextId` | `id`, `contextId` |
| `state` | `status.state` (short name) |
| `updatedAt` | `status.timestamp` |
| `createdAt`, `from`, `to`, `stalled?` | `metadata[TEAM_EXTENSION_URI]` of the task |
| `history[]` `{ from, text, parts? }` | `history[]`: `from` is `metadata[TEAM_EXTENSION_URI].from` of the message, `text` the text parts, `parts` the others |
| `artifacts[]` `{ artifactId, name, description?, parts }` | `artifacts[]` |

The view leaves out `messageId`, `referenceTaskIds`, `status.message` (it is the
last history entry that came with a state change) and the pane id. The A2A
`Task` served on the member's A2A endpoint is stripped of local-only data
(pane ids, `stalled`); this view is not, because it is for members of the team.
The whole stored task is `projects/<id>/tasks/<taskId>.json`.

## Data types

- **Fields:** camelCase JSON, as in A2A section 5.5.
- **States:** the API takes and shows short names: `submitted`, `working`,
  `input-required`, `auth-required`, `completed`, `failed`, `canceled`,
  `rejected` (`TASK_STATE_` removed, lower case, `_` as `-`). The A2A endpoint
  uses the ProtoJSON strings (`TASK_STATE_WORKING`).
- **Timestamps:** ISO 8601 in UTC with `Z` and milliseconds, e.g.
  `2026-12-05T10:30:00.000Z`.
- **Parts:** one of `text`, `raw` (base64), `url`, `data`, plus optional
  `filename`, `mediaType`, `metadata`. Message text is the text parts joined
  with newlines.
- **Ids:** task ids are opaque strings (`T-<n>` for tasks made here, `R-<n>`
  for tasks mirrored from a remote agent). `contextId` is the project's
  `contextId` unless the sender gave another.

## Errors

Failures are JSON-RPC errors, with HTTP 200 once the request got past
authentication.

| Code | Name | When |
| --- | --- | --- |
| -32700 | Parse error | The body is not JSON. |
| -32600 | Invalid request | Not a single JSON-RPC 2.0 request with an id. |
| -32601 | Method not found | Not one of the four methods. |
| -32602 | Invalid params | Bad params, and every rule failure without an A2A name (see below). `message` is the reason. |
| -32001 | `TaskNotFoundError` | No such task in the project. |
| -32002 | `TaskNotCancelableError` | Not raised by this API (cancelling is A2A `CancelTask`). |
| -32004 | `UnsupportedOperationError` | `agent/updateTask` on a finished task. |
| -32005 | `ContentTypeNotSupportedError` | HTTP 415. |
| -32009 | `VersionNotSupportedError` | `A2A-Version` is not `1.0`. |

A2A errors carry `error.data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo",
"reason": "TASK_NOT_FOUND", "domain": "a2a-protocol.org", "metadata": { … } }]`.

Rule failures that are plain text with code -32602: `id is required`, bad
values (`pageSize must be a whole number from 1 to 100`, `Invalid pageToken: …`,
`Invalid cursor: …`, `returnWhen must be "any" or "all"`, `state must be one of
…`, `state completed needs a message: the one-sentence result.`, `Nothing to
update: pass state, message or artifacts.`) and authorization
(`Not allowed: only the assignee (p1) can update T-7.`, `Not allowed: T-7 is
between orchestrator and p1; only they and the orchestrator may read it.`).
The store refuses any change to a finished task, so a race gets the same error
as a late call.

## Who may call what

| Method | Caller |
| --- | --- |
| `agent/getTask` | the sender, the assignee, the orchestrator |
| `agent/listTasks` | any member: the orchestrator sees every task, others the tasks they sent or were assigned (filters only narrow that) |
| `agent/updateTask` | the assignee only |
| `agent/wait` | any member; same visibility as `agent/listTasks` |

## The nudge

Claude Code and opencode only start a turn when text is submitted, so a change
the other side must act on also types one short line into its pane, marked
`[from <label>]`. The daemon does it. It is part of the behavior, not of the
result: results say whether it happened (`nudged`, `error?`, `warning?`).

A nudge is never typed into a pane that shows a shell (the agent has not
started, has quit or failed to launch): the shell would run the line as a
command. The daemon looks at the pane's foreground process first. If only a
shell runs there, the task is still created (it stays in the store for
`task_list` / `task_get`), and the result is `nudged: false, exited: true`
with a `reason` naming `relaunch_agent`.

| Change | Made by | Nudge to | Text after the marker |
| --- | --- | --- | --- |
| A2A `SendMessage` (new task) | the sender | assignee | `T-7: <summary> (task_get T-7)` |
| A2A `SendMessage` with `taskId` | the sender or the orchestrator | assignee | `T-7 reply: <summary> (task_get T-7)` |
| A2A `CancelTask` | the sender or the orchestrator | assignee | `T-7 canceled: <reason or "no reason given">. Stop work on it.` |
| `agent/updateTask` to `input-required`, `auth-required`, `completed`, `failed`, `rejected` | the assignee | sender, only if it is a worker | `T-7 <state>: <summary>` |
| the daemon's monitor: the pane went quiet on an open task | the daemon | assignee | `[iterm-mcp] You stopped without updating task T-7. Call task_update …` |

The summary is the first line of the message, cut to 120 characters. The
orchestrator's pane and a member without a pane (a remote one) are never
nudged: they use `agent/wait`. For a local member caller, the A2A `SendMessage`
result carries the outcome next to the task as `nudge: { nudged, error?,
warning?, reason?, exited?, delivered?, note? }`, and `CancelTask` returns the Task with the same `nudge` field.
A `SendMessage` to the orchestrator has `nudged: false, delivered: "events"` and a `note`: the task is stored `submitted`, and the orchestrator learns through `agent/wait` and `task.updated` events ([events](events.md)). That is not a failure.
Remote callers get the plain A2A shapes.

## Examples

Shown as the caller named in each case, in project `a2a-team-format` whose
`contextId` is `6f1c1d0e-7d0c-4a52-9a54-0e4f7d1a2b11`. Every request goes to
`/_agent/p/a2a-team-format/<label>/` with that member's bearer token.

### agent/getTask (as p1)

Request:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "agent/getTask", "params": { "id": "T-7", "historyLength": 2 } }
```

Result:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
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
}
```

An unknown id fails with code -32001 (`TaskNotFoundError`, "no task T-99 in
project a2a-team-format."); a member that is neither the sender nor the
assignee gets -32602, "Not allowed: T-7 is between orchestrator and p1; only
they and the orchestrator may read it."

### agent/listTasks (as the orchestrator)

The tasks waiting on someone, one per page, with only the last message of each.

```json
{ "jsonrpc": "2.0", "id": 2, "method": "agent/listTasks", "params": { "state": "input-required", "pageSize": 1, "historyLength": 1 } }
```

Result:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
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
}
```

There is no `artifacts` field because `includeArtifacts` was not set. The next
page is the same request plus `"pageToken": "eyJvIjoxLCJpZCI6IlQtNyJ9"`; its
result has `"nextPageToken": ""`.

### agent/updateTask (as p1)

```json
{
  "jsonrpc": "2.0", "id": 3, "method": "agent/updateTask",
  "params": {
    "id": "T-7",
    "state": "completed",
    "message": "Retry added, 14 tests pass.",
    "artifacts": [{ "name": "branch", "text": "feat/retry" }]
  }
}
```

Result (the sender is the orchestrator, so nobody is nudged):

```json
{ "jsonrpc": "2.0", "id": 3, "result": { "taskId": "T-7", "state": "completed", "nudged": false } }
```

If the sender were another worker, `nudged` would be `true` and its pane would
receive `[from p1] T-7 completed: Retry added, 14 tests pass.`

### agent/wait (as the orchestrator)

```json
{ "jsonrpc": "2.0", "id": 4, "method": "agent/wait", "params": { "timeoutSeconds": 30, "cursor": "<cursor from the last result>" } }
```

Result after p1's update above:

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "result": {
    "changed": [
      {
        "id": "T-7", "from": "orchestrator", "to": "p1", "state": "completed",
        "lastMessage": "Retry added, 14 tests pass.",
        "artifacts": [{ "name": "branch", "value": "feat/retry" }]
      }
    ],
    "cursor": "<next cursor>"
  }
}
```

Nothing changed in time: `{ "changed": [], "timedOut": true, "cursor": "…" }`.
