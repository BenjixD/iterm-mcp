import { a2aEnabled } from './TaskStore.js';

/**
 * Server instructions, sent in the initialize result. Claude Code and opencode
 * put them in the system prompt, so they are the one place that is always in
 * view when the agent decides between iTerm workers and its built-in subagents.
 * Keep it short: every session pays for it.
 */
const BASE_INSTRUCTIONS = `iterm-mcp starts agent workers as separate, full conversations in iTerm panes. The user can watch them, type to them, and resume them later; they can ask the user questions and keep working after their first task.

Use iTerm workers instead of your built-in subagent / Task / background-agent tool when any of these hold:
- The user asks for other sessions, agents, workers, helpers, players or terminals to do something themselves (not just to look something up for you). In opencode the subagent tool calls its children "child sessions"; when the user says "sessions" they mean these iTerm sessions.
- The work writes code or runs long: features, refactors, migrations, tests, done in parallel with you.
- Workers interact over several rounds, with you or each other: games, debates, back-and-forth reviews.
- The user may want to watch, steer, ask follow-ups, or continue the work later, or a worker may need the user's input.

Use subagents for agents that only search, read, analyse or summarise and report back to you, even several in parallel and even when the user says "agents", as long as nobody needs to watch or continue them; and whenever the user asks for a subagent by name.

One worker: the iterm-spawn skill. Several: iterm-fanout. Checking on or messaging workers: iterm-project-status.`;

const TASK_INSTRUCTIONS = `

Tasks: assign work with task_send, wait with task_wait, answer with task_reply.`;

/** The instructions, with the task sentence only when A2A is on. */
export function serverInstructions(env: NodeJS.ProcessEnv = process.env): string {
  return a2aEnabled(env) ? BASE_INSTRUCTIONS + TASK_INSTRUCTIONS : BASE_INSTRUCTIONS;
}

export const SERVER_INSTRUCTIONS = serverInstructions();
