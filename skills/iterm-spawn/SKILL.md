---
name: iterm-spawn
description: Start one agent worker (Claude Code or opencode, matching yours) as a separate conversation in an iTerm pane the user can watch, type to, and resume later, or open a plain shell pane (dev server, logs). Use when the user wants another session, helper, agent or terminal to do a task itself, especially long or code-writing work, work the user may want to steer or follow up on, or work that may need to ask the user something. Prefer this over a built-in subagent unless it only searches, reads or summarises and reports back to you. For several workers, use iterm-fanout.
argument-hint: "[task] [repo path]"
allowed-tools: mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__add_session_to_project
---

# Spawn a single session

In opencode with Code Mode, these tools live under `tools["iterm-mcp"]`: call
them inside `execute` as `await tools["iterm-mcp"].<tool>({ ... })`, with the
arguments this skill gives. You don't need to `search` for them first. Do
several calls in one `execute` when they don't depend on each other's
results.

Use this for one extra session. For a plan with several action items, use the
`iterm-fanout` skill instead.

1. **Work out the task.** From `$ARGUMENTS` and the conversation: what the new
   session should do, which directory it works in (ask if unclear), and whether
   it needs an agent (the same CLI you run in) or just a shell (for example to run a dev server or
   tail logs).
2. **Pick a project, if any.** If the user mentioned a project, or one from
   `list_projects` clearly fits, use it. Otherwise don't create one for a single
   session unless asked.
3. **Open the session.** `create_session` with `workers: 1`. In opencode,
   also pass `sessionId`: your pane, the part after the colon in
   `echo $ITERM_SESSION_ID` (Claude Code's server already knows it). It opens the pane beside yours (or in a new
   window if yours is too small) and returns it; your own pane is never in the
   result. If you already have worker panes open, pass `addTo` with one of
   their session ids instead, so the new pane joins that group and your pane
   isn't split again. If the user asked for a tab, use `location: "tab"`
   instead.
4. **Start it.**
   - Agent: `launch_agent` with `sessionId`, `workingDirectory`, a short
     kebab-case `label`, `projectId` if any, and a `prompt` brief. It runs
     Claude Sonnet 5.5 unless the user asked for another model (`model`). The new
     session can't see this conversation, so the brief must stand alone: the
     goal, the relevant context and decisions, the files involved, what done
     looks like, and that the user may type to it directly. Ask it to end with
     `STATUS: done | blocked | needs-input — <one sentence>`. Keep the brief
     to the task: no boilerplate about who you are or how to format replies.
   - Shell: `write_to_terminal` with `sessionId` to `cd` and run the command,
     then `add_session_to_project` with `kind: "shell"` if there's a project.
5. **Check it started.** `wait_for_sessions` on the session with
   `timeoutSeconds: 60` and `outputLines: 15`. If it comes back with
   `needsApproval` (a trust or permission prompt), tell the user in one line
   what it's asking and call `wait_for_sessions` again with
   `waitThroughApprovals: true`, rather than asking whether to continue. If it's waiting on a trust or permission prompt,
   tell the user; don't answer it for them.
6. **Report** the session id, where it is (window/tab), and what it's doing.
