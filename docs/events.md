# Worker events

The server implements the [MCP Events extension](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`, SEP-3415) with push delivery, so an opencode orchestrator can be woken when a worker needs it instead of blocking in a watch loop. It serves both protocol eras over stdio: Claude Code opens with `initialize` (2025 era, no events), and opencode with `server/discover` (2026-07-28), which events need.

| Event | When |
| --- | --- |
| `worker.attention` | A worker needs someone: a permission or trust prompt, a model it can't use, a crashed or stopped agent, or it went quiet on a task without updating it (`kind: "stalled"`). |
| `task.updated` | A task was created or changed: new task, state change, reply, artifact, or flagged stalled. `data` has `taskId`, `contextId`, `status.state`, `from`, `to`, `by`, `summary?`, `artifacts?` and `stalled?`. |

Arguments: `projectId?` (default every project) and `labels?` (a worker's label; for `task.updated`, the sender or assignee). `task.updated` also takes `states?` (e.g. `["input-required","completed","failed","canceled"]`: only changes that leave the task in one of them) and `withMessage?` (only changes that came with a message); both default to everything, and an update flagged stalled is always delivered. They keep an orchestrator from being woken by every `working` ping. A `worker.attention` event's `data` has `projectId`, `label`, `sessionId`, `kind`, `state`, `reason?` and `confidence: "confirmed"`.

- **Messages to the orchestrator.** A worker's `task_send` to `orchestrator` is a new task in `submitted` and a `task.updated` event with `to: "orchestrator"`; the orchestrator's pane is never typed into, and `task_send` says so (`nudged: false, delivered: "events"`). Don't narrow `task.updated` with `states` if you want those: `submitted` is not an action state. Subscribe without `states` and filter in the automation's code (the `iterm-project-status` recipe wakes on `to === "orchestrator"`, an action state, or `stalled`).
- **Confirmed states only.** A monitor reads the agent panes every 4 seconds and reports a state after two polls in a row. `unsent` and `starting` are guesses and never produce events.
- **Durable.** Events are appended to `$ITERM_MCP_HOME/projects/<id>/events.jsonl`, and every delivery (heartbeats too) carries a cursor, so a client that resubscribes with its cursor gets what it missed. If those events are gone (log trimmed past 5,000 entries, or older than `maxAgeMs`), the stream starts with `truncated: true`.
- **One monitor,** in the A2A daemon ([A2A tasks](a2a.md)), watching pane health and stalled tasks.

In opencode: `tools.opencode.list_mcp_events({ server: "iterm-mcp" })`, then `tools.automation.create({ trigger: { type: "event", server: "iterm-mcp", event: "worker.attention", args: { projectId } }, action: ... })`. The `iterm-project-status` skill has ready-made automations for `task.updated` and `worker.attention`, plus a 10-minute timer that warns when iterm-mcp itself is down.
