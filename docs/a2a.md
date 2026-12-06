# A2A tasks

Agents never hand each other work by typing into panes. Every member of a project (the orchestrator included) talks to the others through [A2A v1.0.0](https://a2a-protocol.org/v1.0.0/specification) tasks: assignments, questions, answers, status and results are structured records (task states, message history, artifacts), not screen text. Panes, the user typing into them and the team file stay; pane reading is only a health check for what an agent can't report itself (permission prompts, crashes, a model that is unavailable).

```
pane (model) ──MCP task_* tool──▶ iterm-mcp process ──A2A JSON-RPC / executor API──▶ daemon
```

* **The daemon is required.** `iterm-mcp-a2a` (`build/a2a/daemon.js`) is started by iterm-mcp on the first project. It is the only writer of the task store, nudges panes, runs the pane monitor and follows tasks given to remote agents. Port: `ITERM_MCP_A2A_PORT`, else a free loopback port; it listens on loopback only.
* **Every member has a bearer token,** minted when it joins, rotated on every launch and relaunch, dropped when it leaves. The task tools call the daemon with the caller's own token, so the sender is always the caller's label, never a tool argument ([Tokens](a2a-local.md#tokens)).
* **Clients speak standard A2A:** `SendMessage`, `GetTask`, `ListTasks`, `CancelTask` and `SubscribeToTask` at `http://127.0.0.1:<port>/p/<projectId>/agents/<label>/`, with an Agent Card at `.well-known/agent-card.json` under it.
* **Remote agents** (their tools are listed only with `ITERM_MCP_ALL_TOOLS=1`; any A2A SDK) join in both directions: `a2a_issue_token` lets one send tasks to members, `add_remote_agent` lets members give it work with the same `task_send`, `task_wait` and events.
* **The executor API** covers the assignee side that A2A doesn't define (my tasks, `task_update`, waiting for work), at `/_agent/p/<projectId>/<label>/`. Spec: [docs/a2a-binding.md](a2a-binding.md).

A new task or a reply types one short line (`[from orchestrator] T-7: <summary>`) into the assignee's pane to wake it; the orchestrator's pane is never typed into. It learns of changes through `task_wait` or the `task.updated` event. `projects/<id>/a2a-log.md` has one line per change: the `iterm-fanout` skill offers a pane that runs `tail -f` on it, so you can follow the team without expanding tool results.

| Tool | A2A operation | What it does |
| --- | --- | --- |
| `task_send` | `SendMessage` | Sends a task to one or more members (`to`: a label, a list, or a JSON-encoded list; `message`; `contextId?`), one task per recipient. `messages: [{ to, message }]` sends a different message to each. |
| `task_get` | `GetTask` | The whole task: state, history, artifacts. |
| `task_list` | `ListTasks` | Lists tasks, newest update first, with filters (`contextId`, `state`, `from`, `to`, `statusTimestampAfter`) and paging (`pageSize`, `pageToken`). The orchestrator sees every task; others see the tasks they sent or were assigned. |
| `task_update` | executor API | The assignee sets `working`, `input-required`, `auth-required`, `completed`, `failed` or `rejected`, with a message and artifacts. |
| `task_reply` | `SendMessage` with a task id | The sender or orchestrator answers a question or adds to a task. |
| `task_cancel` | `CancelTask` | Cancels a task. |
| `task_wait` | executor API | Waits (at most 60 s) for a watched task to change, and returns early when an assignee needs attention. |
| `add_remote_agent` | n/a | Listed only with `ITERM_MCP_ALL_TOOLS=1`. Orchestrator only. Registers a remote A2A agent by `cardUrl` (`label`, `role?`, `credential?`, which goes to the macOS Keychain). |
| `a2a_issue_token` | n/a | Listed only with `ITERM_MCP_ALL_TOOLS=1`. Orchestrator only. Gives a remote agent a bearer token to send tasks to this project (`label`, `role?`, `ttlDays?` default 30, max 365). The token is shown once, with its `expiresAt`. Issuing again for the label rotates it: the old token works for `graceMinutes?` (default 15, max 1440), then stops. |
| `a2a_revoke_token` | n/a | Listed only with `ITERM_MCP_ALL_TOOLS=1`. Orchestrator only. Revokes a remote agent's token at once, one in a grace window too. |
| `a2a_list_tokens` | n/a | Listed only with `ITERM_MCP_ALL_TOOLS=1`. Orchestrator only. Lists the project's tokens by label: kind (`member` or `remote`), `createdAt`, `expiresAt`, and whether a rotation grace window is open. Never shows tokens or hashes. |

Tasks keep a project `contextId` unless you pass another, and a task to a remote member carries the shared context as message parts. Design: [docs/a2a-local.md](a2a-local.md) (approved), with the history in [docs/a2a-design.md](a2a-design.md) and [docs/a2a-phase2.md](a2a-phase2.md).
