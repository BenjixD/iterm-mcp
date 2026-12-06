# Design: phase 2, A2A over JSON-RPC/HTTP and remote agents

Status: implemented, then partly **superseded by [a2a-local.md](a2a-local.md)**:
it adds member tokens for local panes, makes the daemon required (no
`ITERM_MCP_A2A_HTTP` flag), makes it the only writer of the task store, adds the
executor API for the assignee side, and cards list only the JSONRPC interface.
Sections marked "Superseded" below say what changed. Builds on docs/a2a-design.md (v1: tasks as A2A
v1.0 objects in shared files, the task_* tools as the custom `mcp-tasks`
binding, Agent Cards and context.json for every member) and
docs/a2a-binding.md.

## Goal

Agents built on the standard A2A SDKs (Google ADK, a2a-python, a2a-js, …)
can work with an iterm-mcp project in both directions:

- **Remote senders:** a remote agent finds a member's Agent Card, sends it a
  task over A2A JSON-RPC, follows it, answers its questions and gets the
  result. To the pane worker it looks like any other task (`[from <remote>]
  T-9: …`).
- **Remote assignees:** the orchestrator or a worker gives a task to a remote
  A2A agent with the same `task_send`, and follows it with the same
  `task_wait` and events, as if it were a pane.

Nothing changes for local members: panes keep using the task_* tools. (Superseded:
a2a-local.md makes those tools thin A2A/executor clients of the daemon, which is
the single writer of the store.)

## Decisions to approve

| # | Decision | Recommendation | Why |
| --- | --- | --- | --- |
| D1 | Where the HTTP server runs | **One daemon per machine** (`iterm-mcp-a2a`), started on demand, serving every A2A project | Claude Code runs one iterm-mcp per pane and opencode one shared, so no MCP process is a stable owner. Remote assignees need a long-lived follower anyway. The state is already in files, so the daemon holds none that matters and restarts cheaply. |
| D2 | Streaming | **Declare `streaming: true`**: SSE on the HTTP binding, and in the mcp-tasks binding the MCP `task.updated` event stream (plus `task_wait`) as its equivalent | Spec 5.1: every declared interface must offer the same operations, and capabilities are per card. The MCP event stream is a server-push stream of the same status changes. |
| D3 | Push notifications | **Not in phase 2** (`pushNotifications: false`; the config methods return `PushNotificationNotSupportedError`) | Webhooks to remote clients need outbound HTTP, retries and auth. SSE and polling cover the use cases. |
| D4 | Ids of tasks mirrored from a remote agent | **Local id `R-<n>`**, remote id kept in metadata | Remote ids are arbitrary strings and may collide across agents or be unsafe as file names. |
| D5 | Network exposure | **Loopback only by default.** Other interfaces only with explicit config and TLS (or a reverse proxy or tunnel in front) | The spec requires HTTPS outside development. Loopback already covers headless agents on the same Mac. |
| D6 | Shared context for remote members | **Sent as message parts**: the first task to a remote member in a context carries context.json's parts. Never a file path. | A2A's own way to share context. Remote agents can't read our files. |

## 1. The daemon

- `build/a2a/daemon.js`, also runnable as `npx iterm-mcp-a2a`. One process per
  `$ITERM_MCP_HOME`, recorded in `$ITERM_MCP_HOME/a2a/daemon.json` (`pid`,
  `port`, `startedAt`) with a pid check like MonitorLock.
- **Started by** any iterm-mcp process (superseded: no flags, the daemon is
  required, and its pid is checked on every task tool call; before: when
  `ITERM_MCP_A2A_HTTP=1` and a project has A2A on) (`create_project`, or the first `task_send` to a remote
  member): spawn detached if `daemon.json` is missing or its pid is dead. Port:
  `ITERM_MCP_A2A_PORT`, else a random free loopback port, kept across
  restarts when free.
- **Exits** after 30 minutes with no A2A project that has live members, no
  open SSE streams and no followed remote tasks.
- **State:** none of its own beyond in-memory streams and followers. On start
  it rebuilds the followers from the store (open `R-*` tasks).
- **Card URLs:** the daemon serves cards with the HTTP interface, so the URL is
  right even after a port change. (Superseded: the mcp-tasks interface is
  retired; cards list only JSONRPC.)

## 2. HTTP surface (JSON-RPC binding, spec section 9)

Base URL per member: `http://127.0.0.1:<port>/p/<projectId>/agents/<label>/`.

| Path | What |
| --- | --- |
| `GET …/agents/<label>/.well-known/agent-card.json` | The member's Agent Card (public, no auth): name, description, skills, `supportedInterfaces` (JSONRPC here, then mcp-tasks), `capabilities` (streaming true, push false, extended card false, team extension), `securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } }`, `securityRequirements` |
| `POST …/agents/<label>/` | JSON-RPC 2.0, `application/json`; streaming methods answer `text/event-stream` |
| `GET /.well-known/agent-card.json` | 404 (several agents per host; each has its own path) |

Methods:

| Method | Behaviour |
| --- | --- |
| `SendMessage` | No `taskId`: creates a task from the token's member to `<label>` (like `task_send`), nudges the pane. With `taskId`: a reply (like `task_reply`). `returnImmediately: true` returns the Task at once. Otherwise (spec default) it holds the request until the task is terminal or interrupted (`input-required` / `auth-required`), up to 10 minutes, then returns the current Task. |
| `SendStreamingMessage` | Same, as SSE: the Task first, then `statusUpdate` / `artifactUpdate` events from the EventLog; closes when the task is terminal. |
| `GetTask` | `historyLength` supported. |
| `ListTasks` | As `task_list`: scoped to the caller, newest update first, page tokens, `includeArtifacts`. |
| `CancelTask` | As `task_cancel`. Already terminal: `TaskNotCancelableError`. |
| `SubscribeToTask` | SSE from the task's current state. |
| Push config methods | `PushNotificationNotSupportedError` (-32003). |
| `GetExtendedAgentCard` | `ExtendedAgentCardNotConfiguredError` (-32007). |

- **Errors:** spec 5.4 codes (`TaskNotFoundError` -32001, `TaskNotCancelableError`
  -32002, `UnsupportedOperationError` -32004, `ContentTypeNotSupportedError`
  -32005, `VersionNotSupportedError` -32009), JSON-RPC -32600/-32601/-32602 for
  malformed requests, HTTP 401 with `WWW-Authenticate: Bearer` for a missing or
  bad token.
- **Service parameters:** `A2A-Version` (accept `1.0`, missing means `1.0`,
  else `VersionNotSupportedError`) and `A2A-Extensions` (we only require
  nothing; the team extension is optional for remote clients).
- **Visibility:** a remote client sees only tasks it sent or was assigned, and
  every Task and Message it gets has local-only data removed: no pane ids
  (`toSessionId`), stalled flags or other `metadata[TEAM_EXTENSION_URI]` fields
  except `from` and `to`.
- **Implementation:** `node:http` and a small JSON-RPC router, no runtime
  dependencies. SSE reuses the EventLog tail reader from #16.

## 3. Identity and auth

- **Remote members** are roster entries with `kind: "remote"` (new
  SessionKind): `label`, `role`, and for an assignee also `cardUrl` and the
  credentials to call it. They appear in TEAM.md and get an Agent Card like
  everyone else (for an assignee: a copy of its fetched card, re-fetched daily).
- **Tokens (extended by a2a-local.md: every local member has a token too,
  minted when it joins, in `members.json`):** a new tool `a2a_issue_token { projectId, label, role? }`
  (orchestrator only) adds or reuses the remote member and returns a bearer
  token once. Only its sha256 is stored, in
  `projects/<id>/a2a/tokens.json`. `a2a_revoke_token { projectId, label }`
  removes it. The token decides the sender: a request's claimed sender is
  ignored, as Sender.ts does for panes.
- **Credentials we hold** for remote assignees (their bearer token or API key)
  go in the macOS Keychain (`security add-generic-password`), not in
  projects.json. The tool takes it once and never prints it.

## 4. Remote members as assignees (iterm-mcp as an A2A client)

- `add_remote_agent { projectId, label, cardUrl, role?, credential? }`
  (orchestrator only): fetches the card, checks `supportedInterfaces` for
  `JSONRPC` (else `HTTP+JSON` later) and protocol version 1.x, stores the
  member and its card.
- `task_send` to a remote member: the daemon (the iterm-mcp process asks it
  over loopback) sends `SendMessage` with `returnImmediately: true`, the brief
  and, the first time in this context, the context parts (D6). It mirrors the
  returned Task as `R-<n>`, with `metadata[TEAM_EXTENSION_URI].remote = {
  label, taskId, cardUrl }`.
- **Following:** `SubscribeToTask` over SSE if the card says streaming, else
  `GetTask` polling (2 s, backing off to 30 s). Each change becomes a
  `TaskStore.update(by: <remote label>)`, so `task.updated` events,
  `task_wait`, the team log and the monitor behave exactly as for panes.
- `task_reply` and `task_cancel` on an `R-*` task go out as `SendMessage`
  (with `taskId`) and `CancelTask`. Errors from the remote end become a
  `system` message on the task, and after 3 failures the task is flagged
  `stalled` with a `worker.attention` event.

## 5. Changes to existing code

(Superseded in part: `TaskTools.ts` is now a thin client and the task rules
live in `src/a2a/TaskService.ts`; `WorkerMonitor.ts` runs in the daemon. See
a2a-local.md.)

- `A2ATypes.ts`: `SecurityScheme` / `SecurityRequirement` types,
  `JSONRPC_BINDING = "JSONRPC"`, `StreamResponse`.
- `AgentCard.ts`: build the served card (HTTP interface first, security
  fields), and copy and refresh remote members' cards.
- `ProjectStore.ts`: `kind: "remote"` members (no pane), with TEAM.md showing
  "remote" in the Session column.
- `TaskTools.ts`: route `task_send` / `task_reply` / `task_cancel` for remote
  members through the daemon. Never nudge them.
- `WorkerMonitor.ts`: skip remote members (they have no pane).
- `docs/a2a-binding.md`: streaming equivalence (D2). (Superseded: it becomes
  the executor API spec.)
- New: `src/a2a/daemon.ts`, `server.ts` (HTTP + JSON-RPC + SSE), `client.ts`
  (outbound A2A), `follower.ts`, `tokens.ts`, `project.ts` (visibility and
  stripping).

## 6. Testing

- **Unit:** the JSON-RPC router (every method, error codes, auth, version
  header), stripping, tokens, the follower's state mapping (with a fake
  remote), daemon start and stop and the stale pid.
- **Conformance:** `@a2a-js/sdk` as a dev dependency only (pinned to a release
  at least 3 days old). Its client talks to our daemon: card discovery,
  SendMessage (blocking and `returnImmediately`), streaming, GetTask, ListTasks,
  CancelTask, SubscribeToTask, error codes. Its server is a fake remote agent
  for the assignee path. Optionally the A2A TCK (a2a-tck) run by hand before a
  release.
- **End to end:** a guess-game variant where one player is a headless remote
  agent (an a2a-js server wrapping `claude -p`), using the eval's A2A mode.

## 7. Work split (after approval)

| Worker | Owns |
| --- | --- |
| `a2a-server` | daemon, HTTP/JSON-RPC/SSE server, served cards, tokens and the token tools, visibility, server tests |
| `a2a-client` | `add_remote_agent`, outbound client, follower, `kind: "remote"` members, task-tool routing, monitor skip, client tests with a fake remote |
| `a2a-conformance` | SDK conformance tests (both directions), docs (binding streaming equivalence, README, design), the remote-player eval variant. Starts once the server and client have their first methods. |

## Out of scope

Push notifications, gRPC and HTTP+JSON bindings, signed Agent Cards, OAuth
and OpenID schemes, extended Agent Cards, exposing the daemon beyond loopback
without a user-configured TLS front.
