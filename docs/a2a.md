# A2A tasks

Members of a project (the orchestrator, workers, remote agents) hand each other work as [A2A v1.0](https://a2a-protocol.org/v1.0.0/specification) tasks: assignments, questions, answers and results are structured records (state, message history, artifacts), not screen text. Terms are defined in [architecture.md](architecture.md).

```
pane (model) ──task_* tool──▶ iterm-mcp process ──A2A JSON-RPC / executor API──▶ daemon ──▶ tasks/*.json, events.jsonl
```

## Tasks for a user

| Tool | What it does |
| --- | --- |
| `task_send` | Gives a task to one or more members (`to`: a label or a list; `messages: [{ to, message }]` sends a different message to each). `messageFile` (also per entry) takes the text from a file, so a long brief stays out of the sender's context. One task per assignee. A worker of a team (a project with a charter) may send only to the orchestrator, to a member that checks it or that it checks, and to its `talks-to` pairs; any other recipient is rejected with "Send it to the orchestrator; it decides who does it." A project without a charter has no links to check: any pair may. Replies and updates on a task you were sent are never restricted. |
| `task_get`, `task_list` | Read one task, or list tasks (filters and paging; see the [tool schemas](tools.md)). `task_get` returns the last 2 messages unless `historyLength` asks for more. The orchestrator sees all tasks, others the ones they sent or were assigned. |
| `task_update` | The assignee sets `working`, `input-required`, `auth-required`, `completed`, `failed` or `rejected`, with a message and artifacts. |
| `task_reply`, `task_cancel` | The sender or the orchestrator answers a question, or cancels. |
| `task_wait` | Waits up to 60 s for a watched task to change; returns early when an assignee needs attention. |

States are the A2A ones (`TASK_STATE_*` on the wire); the tools show short names (`input-required`). The caller is always the member whose pane makes the call, never a tool argument. Ids are `T-<n>`, or `R-<n>` for a task mirrored from a remote agent. A task keeps its project's `contextId` unless the sender gives another.

**Mail.** A change the other side must act on (a new task, a reply, a cancel, or a worker's question or result to the sender) is recorded as unread mail for that member in `projects/<id>/mail.json`; only the daemon writes it. Nothing is typed when the change is made, so a send result says `nudged: false, queued: true`. A member's mail is cleared when it reads the task: `task_get`, a `task_list` page, `task_wait`, or the A2A `GetTask` and `ListTasks`.

**Pointers.** Text typed into a working pane would land in the middle of its turn, so the monitor ([events](events.md)) waits until the pane is confirmed idle (two polls, 4 s apart). It then delivers one line for everything the pane has pending, with ids and no task text: `[iterm-mcp] 2 tasks need you (T-7, T-9): task_list`. A Claude worker is started with a Stop hook (`build/a2a/stopHook.js`, passed with `--settings`) that asks the daemon when a turn ends and, if there is a pointer, blocks the stop with it, so the model gets it without anything typed. An opencode worker gets it as a hidden message (opencode's synthetic message, queued behind its turn). A pane that has neither, or where that fails, is typed into, only when idle. `ITERM_MCP_HIDDEN_REMINDERS=0` turns the hook and the hidden message off. The orchestrator's pane is never typed into (it learns through `task_wait` or `task.updated` events), nor a pane that shows a shell. Results report what happened (`nudged`, `queued`, `error?`, `exited?`, `delivered: "events"`).

**Unread.** A task still unread after two pointers (`ITERM_MCP_UNREAD_PUSHES`) or ten minutes (`ITERM_MCP_UNREAD_SECS`) raises `worker.attention` `unread` once, naming the tasks; `task_wait` returns it as `attention`. If the agent has exited, it is raised at once.

**Stalled tasks.** If an agent goes idle on an open task without updating it, it gets one reminder (`[iterm-mcp] T-7 is open and you stopped: task_update it`, in the same line as any pointer; for a Claude worker, once per unchanged state through the Stop hook), then the task is flagged `stalled` and `worker.attention` is raised.

Files, under `$ITERM_MCP_HOME/projects/<id>/`: `tasks/<taskId>.json` (one A2A Task each), `events.jsonl` (see [events](events.md)), `a2a-log.md` (one line per change; the `iterm-fanout` skill can show it with `tail -f`).

## The daemon

`iterm-mcp-a2a` (`build/a2a/daemon.js`, started by iterm-mcp when needed) is one process per home, listening on loopback only (`ITERM_MCP_A2A_PORT`, else a free port; recorded in `a2a/daemon.json`). It is the only writer of tasks, applies the rules (`tasks/TaskService.ts`), keeps unread mail and points idle panes at it, runs the pane monitor, follows remote tasks, and exits after 30 idle minutes (`ITERM_MCP_A2A_IDLE_MS`, in ms; `0` never; idle means no open request, no followed remote task and no live agent pane).

**New build.** The daemon checks its own `build/*.js` (path, size, mtime) every 10 s. When they differ from what it started with and are the same at two checks in a row (so a `tsc` still writing is waited out), it stops once no request is open, whatever the idle setting, removing `daemon.json` and the lock. If it would have stayed up (idle setting `0`, followed remote tasks, or live agent panes) it starts the new build itself right away, with the same environment, so the pane monitor does not go quiet; otherwise the next task call starts it. Live panes and open remote tasks are read back from the project files on start (`gateway.resume()`).

## The A2A binding

Standard A2A JSON-RPC over HTTP at `http://127.0.0.1:<port>/p/<projectId>/agents/<label>/` (`<label>` is the assignee):

| Method | Behavior |
| --- | --- |
| `SendMessage` | No `taskId`: new task from the token's member to `<label>`. With `taskId`: a reply. `returnImmediately` returns at once; otherwise it holds until the task is finished or needs input. |
| `SendStreamingMessage`, `SubscribeToTask` | The same over SSE: the Task, then status and artifact updates, until it is terminal. |
| `GetTask`, `ListTasks`, `CancelTask` | As the tools, scoped to the caller. |
| push-notification methods, `GetExtendedAgentCard` | Not supported (the standard errors). |

The Agent Card is public at `.well-known/agent-card.json` under that URL: one JSONRPC interface, streaming on, bearer auth. It is built from the member (`projects/agentCard.ts`); a remote member's is the one it published. Remote callers get tasks without local data: only `from` and `to` are kept in the team metadata, no pane ids or stalled flags (`a2a/visibility.ts`).

**Auth.** Every request carries `Authorization: Bearer <token>`; the token names the sender (`auth/TokenStore.ts`; only its sha256 is stored, in `projects/<id>/a2a/tokens.json`, mode 0600). Member tokens (panes, orchestrator) never expire and are rotated on every launch; the pane's own copy is in `a2a/members.json` for the task tools. Remote tokens come from `a2a_issue_token` (default 30 days; issuing again keeps the old token for a grace window). `a2a_revoke_token` removes one at once. A token that is revoked or expires also ends the requests and streams it has open. Expired tokens get 401 with `error_description="expired"`.

**Team extension.** Messages list `https://github.com/BenjixD/iterm-mcp/a2a/extensions/team/v1` in `extensions`, and iterm-mcp's own fields (`from`, `to`, `projectId`, `toSessionId`, `stalled`, `remote`) live under that key in `metadata` (`a2a/itermMeta.ts`).

## The executor API

A2A has no calls for the assignee side of a task, so the daemon adds a small JSON-RPC API at `/_agent/p/<projectId>/<label>/`, with the token of `<label>`: `agent/getTask`, `agent/listTasks`, `agent/updateTask` and `agent/wait` return what `task_get`, `task_list`, `task_update` and `task_wait` show. Code: `a2a/executor.ts`; param types in `protocol/contracts.ts`.

`agent/wait` polls the event log about once a second and returns a `cursor`; pass it to the next call and no change is missed or repeated. Failures are JSON-RPC errors: A2A names (`TaskNotFoundError`, `UnsupportedOperationError`, ...) where they exist, else `-32602` with the reason.

## Remote agents

Remote tools are listed only with `ITERM_MCP_ALL_TOOLS=1`.

- **A remote agent calls you:** `a2a_issue_token` gives it a bearer token and adds it to the roster as a remote member; it then uses the binding above. `a2a_list_tokens` shows the project's tokens (never the secrets).
- **You call a remote agent:** `add_remote_agent` (orchestrator only) fetches its Agent Card from `cardUrl` and stores it; `credential` goes to the macOS Keychain. Then `task_send` to it works as for a pane: the daemon sends `SendMessage` and mirrors the remote task as `R-<n>`, following it over SSE if the card says streaming, else by polling (2 s backing off to 30 s). Every change goes through `TaskStore`, so events, `task_wait` and the log behave as for panes. After three failed attempts the task is flagged `stalled`.
