// Tells apart what an orchestrator does itself (reads, searches, runs commands) from what it hands to a worker, in Claude Code and opencode tool calls.
// Shared by the guess-game grader and the routing eval (evals/routing/run.mjs).

const WORK_TOOLS = new Set(['read', 'grep', 'glob', 'bash', 'shell']);
const LAUNCH = /(^|__|\.)launch_agents?\b/;
const TASK_SEND = /(^|__|\.)task_send\b/;

/** A shell command that only writes a file (a brief, a plan): the first line is cat, tee, printf or echo, with no chained command. */
export function writesFileOnly(command: string): boolean {
  const first = command.trim().split('\n')[0] ?? '';
  return /^(cat|tee|printf|echo)\b/.test(first) && /(>|<<)/.test(first) && !/&&|\|\||;|\|/.test(first);
}

/** Read, Grep, Glob or Bash (opencode: read, grep, glob, bash or shell) on the repo. A command that only writes a brief file is not work. */
export function isWork(name: string, input?: unknown): boolean {
  const tool = name.toLowerCase();
  if (!WORK_TOOLS.has(tool)) return false;
  if (tool === 'bash' || tool === 'shell') {
    const command = (input as { command?: unknown } | undefined)?.command;
    return !(typeof command === 'string' && writesFileOnly(command));
  }
  return true;
}

export type Handoff = 'launch' | 'task' | 'subagent';

/**
 * What a call hands to someone else, if anything: workers (launch_agents), a
 * task to a worker (task_send) or a subagent (Task, Agent, subagent). In
 * opencode, iterm-mcp tools are called from `execute` code.
 */
export function handoffOf(name: string, input?: unknown): Handoff | undefined {
  if (name === 'Task' || name === 'Agent' || name === 'subagent' || name === 'task') return 'subagent';
  if (name !== 'execute' && !name.startsWith('mcp__')) return undefined;
  const text = name === 'execute' ? String((input as { code?: unknown } | undefined)?.code ?? '') : name;
  if (LAUNCH.test(text)) return 'launch';
  if (TASK_SEND.test(text)) return 'task';
  return undefined;
}
