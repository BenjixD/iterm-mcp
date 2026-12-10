# Events

The server implements the [MCP Events extension](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`, SEP-3415) with push delivery, so an opencode orchestrator can end its turn and be woken when a worker needs it, instead of polling `task_wait`. Events need a client that opens with `server/discover` (opencode); Claude Code opens with `initialize` and gets none.

| Event | When | `data` |
| --- | --- | --- |
| `task.updated` | A task is created or changed: new task, state change, reply, artifact, or flagged stalled. | `projectId`, `taskId`, `contextId`, `status`, `from`, `to`, `by`, `summary?`, `artifacts?`, `stalled?` |
| `worker.attention` | A worker needs someone: a permission or trust prompt, an unusable model, an exited or stopped agent, a stalled task (`kind: "stalled"`), or tasks the worker has left unread after two pointers or ten minutes (`kind: "unread"`, `taskIds` lists them). | `projectId`, `label`, `sessionId`, `kind`, `state`, `reason?`, `taskIds?`, `confidence` |

Types: `src/events/types.ts`; the schemas the server advertises: `src/events/EventHub.ts`.

**Arguments.** `projectId?` (default: every project) and `labels?` (a worker's label; for `task.updated`, the sender or assignee). `task.updated` also takes `states?` (only changes that leave the task in one of these states, e.g. `["input-required","completed","failed","canceled"]`) and `withMessage?` (only changes that came with a message). A change flagged stalled is always delivered.

**Messages to the orchestrator.** A worker's `task_send` to `orchestrator` is a new `submitted` task and a `task.updated` event with `to: "orchestrator"`; its pane is never typed into, and `task_send` says so (`delivered: "events"`). `submitted` is not an action state, so don't narrow with `states` if you want these; subscribe without `states` and filter in the automation (the `iterm-project-status` recipe wakes on `to === "orchestrator"`, an action state, or `stalled`).

**Only confirmed states.** The monitor in the daemon ([A2A tasks](a2a.md)) reads the agent panes every 4 s (`ITERM_MCP_EVENT_POLL_MS`) and reports a state after two polls in a row; `unsent` and `starting` never produce events.

**Durable.** Events are appended to `$ITERM_MCP_HOME/projects/<id>/events.jsonl` (about the last 5,000), and every delivery, heartbeats included, carries a cursor. A client that resubscribes with its cursor gets what it missed; if those events are gone, the stream starts with `truncated: true`.

In opencode: `tools.opencode.list_mcp_events({ server: "iterm-mcp" })`, then `tools.automation.create({ trigger: { type: "event", server: "iterm-mcp", event: "worker.attention", args: { projectId } }, action: ... })`. The `iterm-project-status` skill has ready-made automations.
