/**
 * Server instructions, sent in the initialize result. Claude Code and opencode
 * put them in the system prompt, so they are the one place that is always in
 * view when the agent decides between iTerm workers and its built-in subagents.
 * Keep it short: every session pays for it.
 */
export const SERVER_INSTRUCTIONS = `iterm-mcp starts agent workers as full, separate conversations in iTerm panes. The user can watch them, type to them and resume them; they can ask the user questions and keep working.

Use iTerm workers, not your built-in subagent / Task / background-agent tool, when:
- The user asks for other sessions, agents, workers, helpers, players or terminals to do something themselves, not just look something up for you. In opencode, "sessions" means these iTerm sessions, not its child sessions.
- The work writes code or runs long (features, refactors, migrations, tests), in parallel with you.
- Workers interact over several rounds, with you or each other (games, debates, back-and-forth reviews).
- The user may want to watch, steer or continue the work, or a worker may need the user's input.

Use subagents for agents that only search, read, analyse or summarise and report back to you, even in parallel and even if the user says "agents", unless someone needs to watch or continue them; and whenever the user asks for a subagent by name.

One worker: skill iterm-spawn. Several: iterm-fanout. Status or messaging: iterm-project-status.

Agents work through A2A tasks: assign with task_send, wait with task_wait, answer with task_reply. The orchestrator's pane is never typed into: workers' tasks to it arrive as events. In opencode, subscribe once with automations on this server's task.updated and worker.attention events (recipe: iterm-project-status) and end your turn; elsewhere use task_wait in rounds of at most 60 s.

The orchestrator plans, assigns, answers and reports; it doesn't investigate, build, run git/gh or read code. A worker (or read-only subagent) does, and returns a short summary. Briefs over a few lines go in a file (promptFile, taskFile, messageFile). Prefer task state to reading panes. State lives in TEAM.md and the tasks, so a fresh orchestrator can take over.`;
