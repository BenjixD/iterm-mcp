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

1. **Work out the task** from `$ARGUMENTS` and the conversation: what the
   session does, its directory (ask if unclear), and whether it needs an agent
   (the same CLI you run) or just a shell (dev server, logs).
2. **Pick a project, if any:** one the user mentioned or from `list_projects`
   that clearly fits. Don't create one for a single session unless asked.
3. **Open the session:** `create_session` with `workers: 1`. In opencode also
   pass `sessionId`: your pane, the part after the colon in
   `echo $ITERM_SESSION_ID` (Claude Code's server knows it). It opens a pane
   beside yours (or in a new window if yours is small); your own pane is never
   in the result. If worker panes are already open, pass `addTo` with one of
   their session ids so the new pane joins that group. For a tab, use
   `location: "tab"`.
4. **Start it.**
   - Agent: `launch_agents` with one entry: `sessionId`, `workingDirectory`, a short
     kebab-case `label`, `projectId` if any, and a `prompt` brief (runs Claude
     Sonnet 5.5 unless the user asked for another `model`). The session can't
     see this conversation, so the brief must stand alone: goal, relevant
     context and decisions, files involved, what done looks like, and that the
     user may type to it directly. No boilerplate about who you are or how to
     report; the team file covers that.
   - Shell: `write_to_terminal` to `cd` and run the command, then
     `add_session_to_project` with `kind: "shell"` if there's a project.
5. **Check it started** (health check, not for results): `wait_for_sessions`
   with `timeoutSeconds: 60`, `outputLines: 15`. On `needsApproval` (trust or
   permission prompt), tell the user in one line what it asks (never answer it
   for them) and call `wait_for_sessions` again with
   `waitThroughApprovals: true` rather than asking whether to continue.
6. **Give it work as a task** if the brief only set the scene: `task_send`
   (`to`: its label, `message`: what to do and what done looks like). Watch with
   `task_wait` (Claude Code; at most 60 s a call) or the automations in
   `iterm-project-status` (opencode); answer with `task_reply`; follow up with a
   new `task_send`.
7. **Report** the session id, where it is (window/tab), and what it's doing.
