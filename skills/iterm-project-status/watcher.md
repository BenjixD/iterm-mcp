# The watcher

The watcher is an opencode worker (label `watcher`, kind `watcher`) that hosts
the team's event automations and keeps its history. Events exist only in
opencode, so a Claude orchestrator gets none: it learns from the watcher's
tasks, `task_wait` attention and `get_project` (`alive: false`). **The watcher
only proposes.** It never launches, relaunches, closes or removes anyone; the
orchestrator decides and tells the user. The server never retires the watcher,
since that would end its automations.

Tools: `tools["iterm-mcp"].<tool>` inside `execute`, as in `SKILL.md`.

## 1. At start: mechanical automations (no model, nothing changed)

Create these once, for the project id in your brief, and skip any that
`tools.automation.list` already shows. They send fixed text only. The cooldown
lives in the automation's `state`.

```js
const projectId = "<id>";
// A task flagged stalled: ask for one line, once per task.
await tools.automation.create({ name: projectId + ": stalled", trigger: { type: "event", server: "iterm-mcp", event: "task.updated", args: { projectId } }, action: { type: "code", code: `
const d = input.event.data;
if (!d.stalled || d.to === "orchestrator" || d.to === "watcher") return;
const seen = (input.state && input.state.seen) || {};
if (seen[d.taskId]) return { state: { seen } };
seen[d.taskId] = true;
await tools["iterm-mcp"].task_send({ projectId: d.projectId, to: d.to, message: "Status of " + d.taskId + " in one line: what is left, and are you blocked?" });
return { state: { seen } };` } });
// A crashed or exited worker: propose, never relaunch. Once per member per 10 minutes.
await tools.automation.create({ name: projectId + ": exited", trigger: { type: "event", server: "iterm-mcp", event: "worker.attention", args: { projectId } }, action: { type: "code", code: `
const d = input.event.data;
if (d.kind !== "exited" && d.kind !== "stopped") return;
const at = (input.state && input.state.at) || {};
if (at[d.label] && input.now - at[d.label] < 600000) return { state: { at } };
at[d.label] = input.now;
await tools["iterm-mcp"].task_send({ projectId: d.projectId, to: "orchestrator", message: "Proposal: " + d.label + " is " + d.kind + ". relaunch_agent it (pane " + d.sessionId + ") and resend its task?" });
return { state: { at } };` } });
```

If the server's event shapes differ from these field names, read one event
(`tools.opencode.list_mcp_events`) and adjust; keep the rules.

## 2. Everything else wakes you once

Subscribe (an automation with `send: { prompt }`, as the orchestrator's recipe
does) to the other `worker.attention` kinds and to `task.updated` with
`forOrchestrator: true`, with a per-task cooldown in `state` so one task wakes
you once per 10 minutes. When woken, judge: is it already handled? Is something
else needed? Send the orchestrator **one** `task_send` with a proposal and the
reason. Don't act yourself.

## 3. History: `projects/<id>/HISTORY.md`

- `## Now` (under 15 lines): who does what, blockers, next. Rewrite it when
  state changes.
- `## Log`: append-only dated lines: decisions, handovers, outcomes, team
  changes and why.

The server appends a line when it retires a worker (`<label> retired: <result>
(branch, PR). Resume: <command>`). Add what the worker did and what is left. A
fresh orchestrator reads `TEAM.md` and this file and takes over; keep both true.

## 4. Organise the team, by proposal

Suggest adding, removing or resuming members, and when an on-demand member is
due. A retired member comes back with `launch_agents` `member: "<label>"`; its
branch is checked out again and its agent session resumed. Finished workers are
not your job to close.

## 5. Digest

"Status" is answered from `HISTORY.md` and `task_list`, without touching
anyone's context: a few lines per worker, needing-attention first.
