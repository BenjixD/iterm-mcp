import { defaultHome } from './ProjectStore.js';

/**
 * Tasks between members of a project (the "data plane" in
 * docs/a2a-design.md), shaped like A2A tasks so an HTTP A2A endpoint can
 * serve them later without changing the model.
 *
 * Every iterm-mcp process on the machine (one per Claude Code pane, one
 * shared by all opencode sessions) reads and writes the same files under
 * $ITERM_MCP_HOME/projects/<projectId>/:
 *
 * - tasks/<taskId>.json   one file per task, replaced atomically (tmp + rename)
 * - tasks.lock/           a mkdir lock around id allocation, task writes and
 *                         event-log appends, so concurrent processes never
 *                         collide on a task id or an event seq
 * - a2a-log.md            the human-readable team log (one line per change),
 *                         for a `tail -f` pane
 * - events.jsonl          the existing EventLog: every change appends a
 *                         `task.updated` event (see TaskEventData)
 *
 * The store does not decide who may do what; the tools do (see
 * docs/a2a-design.md, "Permissions"). It does reject illegal state changes
 * (anything out of a terminal state).
 *
 * CONTRACT: the exported types and the method signatures below are shared by
 * the task-store, task-tools, task-monitor and task-docs workers. Change them
 * only through the orchestrator.
 */

/** A2A task states. `rejected` and `unknown` are not used. */
export type TaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'auth-required'
  | 'completed'
  | 'failed'
  | 'canceled';

export const TERMINAL_STATES: readonly TaskState[] = ['completed', 'failed', 'canceled'];

/** One entry in a task's history (A2A Message, text parts only). */
export interface TaskMessage {
  /** A2A role: 'user' for the task's sender side, 'agent' for the assignee. */
  role: 'user' | 'agent';
  /** Member label of who wrote it: 'orchestrator', 'p1', … or 'system' for the server's own notes. */
  from: string;
  text: string;
  /** ISO 8601. */
  at: string;
}

/** A result attached to a task (A2A Artifact, flattened). Give at least one of text, data or uri. */
export interface TaskArtifact {
  /** e.g. 'branch', 'test-summary', 'report'. */
  name: string;
  text?: string;
  data?: unknown;
  /** A file path or URL. */
  uri?: string;
}

export interface Task {
  /** 'T-1', 'T-2', … unique within the project. */
  id: string;
  projectId: string;
  /** Groups related tasks (A2A contextId). Defaults to the task id. */
  contextId: string;
  /** Sender's member label. */
  from: string;
  /** Assignee's member label. */
  to: string;
  /** Assignee's iTerm pane, for nudges and the monitor. */
  toSessionId: string;
  state: TaskState;
  /** Oldest first. history[0] is the brief. */
  history: TaskMessage[];
  artifacts: TaskArtifact[];
  /** Set by the monitor when the assignee's pane went idle without updating the task; cleared by any update. */
  stalled?: boolean;
  /** The monitor already nudged the assignee about this task going quiet. Cleared by any update. */
  stallNudged?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskInput {
  from: string;
  to: string;
  toSessionId: string;
  /** The brief. Becomes history[0] with role 'user'. */
  message: string;
  contextId?: string;
}

export interface UpdateTaskInput {
  /** Who is making the change (member label, or 'system'). */
  by: string;
  state?: TaskState;
  /** Appended to history. Role is 'agent' if `by` is the assignee, else 'user'. */
  message?: string;
  /** Appended to artifacts. */
  artifacts?: TaskArtifact[];
  /** Monitor only. */
  stalled?: boolean;
  stallNudged?: boolean;
}

export interface TaskFilter {
  from?: string;
  to?: string;
  states?: TaskState[];
  ids?: string[];
}

/** Data of the `task.updated` event written to the project's EventLog on every create and update. */
export interface TaskEventData {
  projectId: string;
  taskId: string;
  from: string;
  to: string;
  state: TaskState;
  /** Who made this change. */
  by: string;
  /** First line of the new message, cut to ~120 chars, if the change added one. */
  summary?: string;
  /** Names of artifacts added by this change. */
  artifacts?: string[];
  stalled?: boolean;
}

/** On when ITERM_MCP_A2A=1. Every task_* tool, the monitor's task checks and the A2A team-file rules depend on this. */
export function a2aEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ITERM_MCP_A2A === '1';
}

/** The first line of `text`, cut to `max` characters with an ellipsis. */
export function summarize(text: string, max = 120): string {
  throw new Error('not implemented');
}

export default class TaskStore {
  constructor(home: string = defaultHome()) {
    throw new Error('not implemented');
  }

  /** Path of the human-readable team log (for a `tail -f` pane). */
  logPath(projectId: string): string {
    throw new Error('not implemented');
  }

  /** Creates a task in state 'submitted' with the next free id. Writes the log line and a task.updated event. */
  create(projectId: string, input: CreateTaskInput): Task {
    throw new Error('not implemented');
  }

  get(projectId: string, taskId: string): Task | undefined {
    throw new Error('not implemented');
  }

  /** Oldest first. */
  list(projectId: string, filter?: TaskFilter): Task[] {
    throw new Error('not implemented');
  }

  /**
   * Applies the change under the project lock, sets updatedAt, clears
   * stalled/stallNudged unless the input sets them, writes the log line and a
   * task.updated event. Throws if the task doesn't exist or is in a terminal
   * state (except a no-op of stalled flags).
   */
  update(projectId: string, taskId: string, input: UpdateTaskInput): Task {
    throw new Error('not implemented');
  }
}
