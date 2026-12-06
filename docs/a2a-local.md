# Design: every member speaks A2A (local panes included)

Status: approved direction (user decisions below), supersedes the mcp-tasks
custom binding of docs/a2a-binding.md and the screen protocol (STATUS lines,
REQUEST lines). Builds on docs/a2a-phase2.md.

## Decisions (approved)

- Local pane agents use A2A on the wire like remote agents: every interaction
  between members is an A2A JSON-RPC call to the daemon.
- Each member (orchestrator included) has its own bearer token, minted when it
  joins (create_project, launch_agent(s), relaunch_agent).
- `STATUS:` lines are gone: workers report only through tasks. Screen reading
  is only a pane health check (permission or trust prompt, model unavailable,
  unsent input, crashed or stopped).
- `send_to_sessions` stays for shell panes and free-form chat. All work between
  agents is tasks.
- The `ITERM_MCP_A2A` and `ITERM_MCP_A2A_HTTP` flags are removed: this is the
  only mode.
- The eval's screen mode and compare.sh are removed (after a final baseline).

## What can't be A2A, and what replaces it

A2A defines client ↔ agent. How an agent implementation reports to the server
hosting it is not part of the protocol (the SDKs call it an agent executor).
Our pane workers are agents hosted by the daemon, so the assignee side of a
task (reading the tasks assigned to me, updating status, adding artifacts,
waiting for new work) goes through a small **executor API** on the daemon,
authenticated with the member's token. Everything a member does as a client
(sending, replying, cancelling, reading and listing tasks it sent, following
them) is standard A2A JSON-RPC at the assignee's endpoint.

## Shape

```
pane (model) ──MCP task_* tool──▶ iterm-mcp process
   resolves caller pane → member label → member token (0600 file)
   ├─ client side:  A2A JSON-RPC  POST /p/<pid>/agents/<to>/   (SendMessage, GetTask, ListTasks, CancelTask, SubscribeToTask)
   └─ agent side:   executor API  /_agent/p/<pid>/<label>/...  (assigned tasks, update, wait)
daemon (single writer of the task store) ── nudges panes, runs the pane monitor, follows remote tasks
```

- **Daemon required.** iterm-mcp starts it on the first project and checks it on
  every task tool call (restarting it if its pid is dead). No MCP process writes
  tasks any more. The daemon is the only writer, and the cross-process lock
  stays only as a guard.
- **Local credentials:** `projects/<id>/a2a/members.json` (mode 0600)
  `{ <label>: token }` for local members, plus their sha256 in tokens.json like
  remote ones. A label's token is minted when it joins and removed when it
  leaves.
- **Tools** (same names, now thin clients):
  - `task_send`: SendMessage to each recipient's endpoint. It gains a batch
    form, `messages: [{ to, message }]`, for different messages per recipient,
    and accepts `to` given as a JSON-encoded string.
  - `task_reply`: SendMessage with `taskId`. `task_cancel`: CancelTask.
  - `task_get`: GetTask at the assignee's endpoint, or the executor API for
    your own assigned task.
  - `task_list`: ListTasks (tasks I sent), merged with executor "assigned to
    me". The orchestrator gets the whole project through an executor project
    view.
  - `task_update`: executor API.
  - `task_wait`: the executor wait endpoint (cursor long-poll over the event
    log, covering tasks I sent and tasks assigned to me).
- **Agent Cards** list only the JSONRPC interface. The mcp-tasks binding is
  retired. docs/a2a-binding.md becomes the executor API spec.
- **Monitor:** WorkerMonitor runs in the daemon (pane health and the stall
  reminder). MCP processes' Events.ts only tails events.jsonl for MCP events.
  `worker.status` and `worker.done` (STATUS-based) are removed; `task.updated`
  and `worker.attention` stay.
- **retask_agent** becomes `task_send` of the new brief. **set_agent_model**
  "after-status" becomes "after-task": it switches when the worker's current
  task reaches a terminal or interrupted state.

## Contract for the migration (src/a2a/contracts.ts)

- **Executor API:** JSON-RPC 2.0 at `POST /_agent/p/<projectId>/<label>/` on
  the daemon, with `Authorization: Bearer <member token>`. The token must
  belong to `<label>`. Errors use A2A_ERROR_CODES. Methods (types in
  contracts.ts, `Executor*`):
  - `agent/getTask` `{ id, historyLength? }`: a task assigned to me, or one I
    sent (the orchestrator may read any).
  - `agent/listTasks`: same filters and paging as task_list, covering tasks I
    sent and tasks assigned to me (orchestrator: the whole project).
  - `agent/updateTask` `{ id, state?, message?, artifacts? }`: assignee only,
    the task_update rules.
  - `agent/wait` `{ taskIds?, returnWhen?, timeoutSeconds?, cursor? }`: the
    task_wait result shape.
- **Client side:** standard A2A JSON-RPC at the assignee's member URL
  (`memberHttpUrl`): SendMessage (new task, or reply with `taskId`), GetTask,
  ListTasks, CancelTask, SubscribeToTask.
- **Daemon-side core:** the task rules (permissions, nudges, summaries,
  remote routing, waits) move from src/TaskTools.ts to
  `src/a2a/TaskService.ts`, which identifies callers by member label. server.ts
  and the executor both use it. src/TaskTools.ts becomes the MCP front end: it
  resolves the caller's pane to a member label and reads that member's token
  (`memberToken()`), then calls the daemon.
- **Member tokens:** `src/a2a/members.ts`: `ensureMemberToken(projectId,
  label)` mints one into TokenStore (sha256) and
  `projects/<id>/a2a/members.json` (0600, clear text, same user only),
  `memberToken(projectId, label)` reads it, and `dropMemberToken(projectId,
  label)` removes it. Called at create_project (orchestrator), launch and
  relaunch (worker), add_session_to_project (agent), and when a member is
  removed or its project deleted.

## Tokens

All tokens live in `projects/<id>/a2a/tokens.json` (sha256 only, mode 0600),
behind `TokenStore` (`issue`, `resolve`, `lookup`, `revoke`, `list`), so the
token format can change without touching callers. Remote entries have an
`expiresAt` (`null` for a member token, which never expires); entries from before expiry existed expire 30 days after
`createdAt` (at once if that is missing).

- **Member tokens** (local panes, also in `members.json`): no expiry. A launch
  or relaunch of the member rotates the token: a new one in `members.json`, the
  old one revoked at once. `ensureMemberToken` only mints one if the member has
  none or its token was revoked.
- **Remote tokens** (`a2a_issue_token`): `ttlDays`, default 30, max 365; the
  result shows `expiresAt`. Issuing again for the same label rotates without
  downtime: the new token works at once, the old one for `graceMinutes`
  (default 15, max 1440; 0 revokes it at once), then it is dropped.
- **Revocation:** `a2a_revoke_token` removes every token of the label, those in a
  grace window too. A member that leaves loses its token.
- **List:** `a2a_list_tokens { projectId }` (orchestrator only) shows each label's
  kind, `createdAt`, `expiresAt` and whether a grace window is open. Never
  tokens or hashes.
- **Live access ends with the token.** A token is checked when a request starts
  and again while it is open (the daemon looks every `pollMs`, 500 ms). When it
  is revoked, rotated out after its grace window, or expires, its held
  `SendMessage` and `agent/wait` requests end with 401, and its open SSE streams
  (`SendStreamingMessage`, `SubscribeToTask`) are closed.
- **Expired tokens** get HTTP 401 with `WWW-Authenticate: Bearer
  error="invalid_token", error_description="expired"` (RFC 6750), on the A2A
  endpoint and the executor API. Unknown, revoked and dropped tokens get 401
  without the description.
- **Delete:** `delete_project` moves the project's whole folder (tokens, tasks,
  events, cards) to `$ITERM_MCP_HOME/archive/<id>-<timestamp>/`, so nothing is
  lost and all its tokens stop working. `create_project` never reuses a
  `projects/<id>/` folder that has no registry entry: it takes the next free id.
  The daemon serves only projects in the registry, whatever files exist.
