---
name: iterm-spawn
description: Start one agent worker (Claude Code or opencode, matching yours) in an iTerm pane the user can watch, steer and resume, or open a plain shell pane (dev server, logs). Use when the user wants another session, helper or agent to do a task itself, especially long or code-writing work, work the user may steer, or work that may need the user's input. Prefer over a built-in subagent unless it only searches/reads and reports back. Several workers: iterm-fanout.
argument-hint: "[task] [repo path]"
allowed-tools: mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__add_session_to_project mcp__iterm-mcp__task_send mcp__iterm-mcp__task_wait mcp__iterm-mcp__task_reply mcp__iterm-mcp__task_get
---

# Spawn a single session

In opencode with Code Mode, call tools inside `execute` as
`await tools["iterm-mcp"].<tool>({ ... })` (no `search` needed); batch
independent calls in one `execute`.

Use this for one extra session; for a plan with several items use `iterm-fanout`.
You hand work over and report; you don't investigate, build, run git/gh or read
code yourself (a worker, or a read-only subagent, does).

1. **Work out the task** from `$ARGUMENTS` and the conversation: what the
   session does, its directory (ask if unclear), and whether it needs an agent
   (the same CLI you run) or just a shell (dev server, logs).
2. **Pick a project, if any:** one the user mentioned or from `list_projects`
   that clearly fits. Don't create one for a single session unless asked.
3. **Open and start it.**
   - Agent: one `launch_agents` call with one entry. Leave `sessionId` out and
     the server opens a pane in your tab (joining the workers already there; a
     new window only if the tab is too cluttered), never your own. In opencode also pass `orchestratorSessionId`: your
     pane, marked `isSelf` in `list_sessions` (never `$ITERM_SESSION_ID`: under
     opencode that is the service's pane). Claude Code's server knows it. Don't pass `addTo` or `layout` unless the user asked. For a tab, call
     `create_session` (`workers: 1`, `location: "tab"`) first and pass its pane
     as `sessionId`. Entry: `workingDirectory`, a short kebab-case `label`,
     `projectId` if any, and the brief (runs Claude Sonnet 5.5 unless the user
     asked for another `model`). A few lines: `prompt`; anything longer: write it
     to a file with your write tool and pass `promptFile`. The session can't see
     this conversation, so the brief must stand alone: goal, relevant context
     and decisions, files involved, what done looks like, and that the user may
     type to it directly. No boilerplate about who you are or how to report; the
     team file covers that. With a project, add `task` (or `taskFile`): what to
     do and what done looks like; it may point at the brief. The server checks
     the agent came up and sends it the task, which covers steps 4 and 5. For
     a team's member pass `member: "<id>"` (its model, command and brief come
     from the charter), and `worktree: true` for its own git worktree and branch (`feat/<label>`, or `feat/<project>-<label>` if that is taken).
   - Shell: `create_session` (`workers: 1`, same placement options), then
     `write_to_terminal` to `cd` and run the command, then
     `add_session_to_project` with `kind: "shell"` if there's a project.
4. **Check it started** (not for results), unless `launch_agents` did with a
   `task`: `wait_for_sessions` with `timeoutSeconds: 60` (a state per pane). On
   `needsApproval` (trust or permission prompt; `health.needsApproval` in
   `launch_agents`), tell the user in one line what it asks (never answer it for
   them) and call `wait_for_sessions` again with `waitThroughApprovals: true`
   rather than asking whether to continue; once it is answered, send the task
   if it wasn't.
5. **Give it work as a task** if no `task` was sent: `task_send` (`to`: its
   label, `message` or `messageFile`: what to do and what done looks like).
   Answer with `task_reply`; follow up with a new `task_send`.
   - **Claude Code:** `task_wait` in rounds of at most 60 s.
   - **opencode:** its messages to you arrive as events, never in your pane. Set
     up the automations once (the server filters and words the message; don't
     write your own filter, and don't pass `states`), then end your turn. On a
     `[iterm-mcp …]` message, handle it by `iterm-project-status` ("Handling
     news"). If `list_mcp_events` fails, poll as in Claude Code. Delete the
     automations when the work is over.

```js
const args = { projectId: "<id>", forOrchestrator: true }; // omit projectId to cover all
for (const event of ["task.updated", "worker.attention"])
  await tools.automation.create({ name: "<project>: " + event, trigger: { type: "event", server: "iterm-mcp", event, args }, action: { type: "code", code: "return { send: { prompt: input.event.data.prompt } };" } });
// Once per machine, skip if listed (opencode doesn't restart an exited local MCP server): warns once per outage.
await tools.automation.create({ name: "iterm-mcp health", trigger: { type: "every", every: "10 minutes" }, action: { type: "code", code: `try { await tools.opencode.list_mcp_events({ server: "iterm-mcp" }); return { state: {} }; } catch (e) {
  if (input.state && input.state.down) return { state: input.state };
  return { state: { down: true }, send: { prompt: "[iterm-mcp health] iterm-mcp is down, so no events arrive. Reconnect it (/mcps in opencode), then check task_list." } };
}` } });
```
6. **Report** the session id, where it is (window/tab), and what it's doing.
