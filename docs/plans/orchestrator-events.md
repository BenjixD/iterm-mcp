# Plan: orchestrator push events and an explicit task_send outcome

Branch `feat/orchestrator-events` (from origin/main 3ea91ea). Nothing is pushed until the orchestrator says so.

## Problem

A worker's `task_send` to `orchestrator` returns `nudged: false` and the task is stored `submitted`. That is by design (`TaskService.paneOf` never returns the orchestrator's pane; it learns through `task_wait` and events), but nothing says so:

- The result looks like a failed delivery, so workers assume the message was lost.
- Nothing tells the orchestrator that push exists. The server instructions don't mention events, and the skills' opencode recipe is a trap for exactly this case: the `task.updated` automation in `iterm-project-status` passes `states: ["input-required", "auth-required", "completed", "failed", "canceled", "rejected"]`. A worker's message to the orchestrator is a new task in state `submitted`, so the server filter drops it. Following the skill to the letter misses every worker-to-orchestrator message. (A hand-built polling loop with a similar filter missed 5 of them for hours.)

Verified in code: `serveStream` applies `states` to every `task.updated` event except `stalled`; task creation logs `task.updated` with `status.state = SUBMITTED`, `from` = worker, `to` = `orchestrator`, `by` = worker.

## Changes

### a. `task_send` outcome for the orchestrator (backward compatible)

When the recipient is the orchestrator, the per-recipient result becomes

```json
{ "taskId": "T-5", "to": "orchestrator", "nudged": false, "delivered": "events",
  "note": "Stored as submitted. The orchestrator is never typed into: it learns through task_wait and task.updated events. Not a failure; don't resend." }
```

- `nudged` stays (and stays `false`); `delivered` and `note` are new optional fields. No change for other recipients, so no extra tokens for the common path.
- Set in `TaskService.sendOne` (and so `sendMany`, the A2A `SendMessage` nudge field in `server.ts`, and `TaskTools.nudgeOf`), type `NudgeResult` gets `delivered?: 'events'` and `note?: string`. `task_update` / `task_reply` results are unchanged (`updateView` already hides `nudged: false`).
- Update the `task_send` description in `toolSchemas.ts` and the table in `docs/a2a-design.md` / `docs/a2a-binding.md` to mention `delivered` and `note`.

### b. Skills

**iterm-project-status, "In opencode: set up automations once"** (the main fix):

1. Fix the `task.updated` automation. Drop the `states` argument (keep `projectId`) and filter in the code action, so it wakes on: any task addressed to the orchestrator (any state, including `submitted`), a state that needs action, or `stalled`. Proposed copy-pasteable form:

   ```js
   await tools.automation.create({ name: "<project>: task updated", trigger: { type: "event", server: "iterm-mcp", event: "task.updated", args: { projectId: "<id>" } }, action: { type: "code", code: `const d = input.event.data;
   if (d.by === "orchestrator") return;
   const act = ["input-required", "auth-required", "completed", "failed", "canceled", "rejected"];
   const state = d.status.state.replace("TASK_STATE_", "").toLowerCase().replace("_", "-");
   if (d.to !== "orchestrator" && !act.includes(state) && !d.stalled) return;
   return { send: { prompt: "[iterm-mcp task] " + d.taskId + " " + d.from + " → " + d.to + ": " + state + (d.stalled ? " (stalled)" : "") + (d.summary ? "\\n" + d.summary : "") + "\\nHandle it as iterm-project-status says (Handling news)." } };` } });
   ```

   `worker.attention` automation unchanged. Code actions run no model, so the broader subscription costs nothing until `send`.
2. Open with the why: events are push, so end the turn instead of polling; a worker's `task_send` to you is never typed into your pane, it arrives as `task.updated` with `to === "orchestrator"`.
3. Add a "Handling news" bullet: a `submitted` task addressed to the orchestrator is a message to you: `task_get`, answer with `task_reply` (or `task_send`), don't leave it `submitted`.
4. Keep Claude Code as the fallback (no MCP events there): `task_wait` rounds. Add one line: if you poll (task_wait or your own automation), treat any open task with `to: "orchestrator"` as news, including `submitted`; don't filter by state. Also say the same for a polling automation in opencode when events are unavailable (list_mcp_events fails).

**iterm-fanout section 7 "Hand over, then watch"**: one sentence up front: "In opencode, subscribe with the automations from `iterm-project-status` (task.updated, worker.attention) and end your turn; in Claude Code, `task_wait` rounds. Workers' tasks to you arrive as events, you are never nudged." Keep "never wait more than ~60 s" for the Claude Code path.

**iterm-spawn step 5**: already points at the automations; add "(`task.updated` / `worker.attention`)" and that workers' messages to the orchestrator arrive as events. One line.

Net skill size change: small (a few lines; the recipe code gets about 3 lines longer).

### c. Server instructions (`src/instructions.ts`)

Append two sentences (kept short, every session pays for them):

> The orchestrator's pane is never typed into: workers' tasks to it arrive as events. In opencode, subscribe once with automations on this server's `task.updated` and `worker.attention` events (recipe: iterm-project-status) and end your turn; elsewhere use task_wait in rounds of at most 60 s.

Update the `task_wait` / `get_project` tool descriptions only if they contradict this (the `wait_for_sessions`/`get_project` description already points at the event automations). Check the routing-eval size note: `yarn measure` before and after to report the extra tokens.

### d. Hint from `create_project` / `launch_agents` (optional)

Proposal: skip. The server can't tell reliably at that point whether the client supports events, and a static hint adds tokens to every launch result. (c) already reaches the orchestrator in the system prompt, and the fan-out skill covers it. Happy to add a one-line `watch` hint to the `create_project` result only if you want it.

### e. Tests

- `test/unit/a2a/TaskService.test.ts`: `sendMany`/`sendOne` to the orchestrator returns `nudged: false, delivered: "events"` and a note mentioning `task_wait` and events; a send to a worker has no `delivered`/`note`; an exited worker still has `exited`, no `delivered`.
- `test/unit/TaskTools.test.ts`: `task_send` passes `delivered` and `note` through from the daemon's `nudge` object; a result without them is unchanged. (Update the existing `to: 'orchestrator'` expectation in TaskService.test.ts line ~138.)
- `test/unit/a2a/server.test.ts`: `SendMessage` to the orchestrator reports the nudge with `delivered`.
- `test/unit/Events.test.ts`: a `submitted` task from a worker to `orchestrator` is delivered with no `states` filter (the case the skill now relies on), and is not delivered with the old `states` filter. Documents why the recipe changed.
- `test/unit/ProjectStore.test.ts`: `SERVER_INSTRUCTIONS` mentions `task.updated`, `worker.attention` and that the orchestrator is not typed into.
- A small test that the skill's code-action filter works: extract the recipe's filter and run it on sample events (submitted to orchestrator wakes; `working` worker-to-worker doesn't; `by: "orchestrator"` doesn't; stalled does). If extracting from the markdown proves brittle, I'll inline a copy and say so.
- Existing checks: `yarn typecheck` and `yarn test`. There is no skill linter; `evals/` are live-agent evals and are not run here.

### Docs

`docs/events.md`: a short "Orchestrator messages" paragraph (task `submitted` to `orchestrator` is a `task.updated`; don't use `states` to cover it). `docs/a2a-design.md` line ~213 / ~291 and `docs/a2a-binding.md` for the new result fields.

## Commits (small)

1. `task_send`: explicit outcome for the orchestrator (`delivered`, `note`) + tests + tool description + a2a docs.
2. Server instructions mention events + test.
3. Skills: fix the `task.updated` recipe, push-first guidance in iterm-project-status / iterm-fanout / iterm-spawn, polling fallback note + filter test + docs/events.md.

## Open questions for the orchestrator

1. OK to drop `states` from the recipe and filter in code (rather than adding a server-side "or to orchestrator" filter)? I prefer client-side: no protocol change, and code actions cost no model tokens.
2. OK to skip (d)?
3. Branch name: your brief says `feat/orchestrator-events`; the team file's convention would be `iterm-mcp-orchestrator-events/orchestrator-events`. I'll use `feat/orchestrator-events` as briefed.
