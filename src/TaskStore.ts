import { defaultHome } from './ProjectStore.js';
import type { Artifact, Part, Task, TaskState } from './A2ATypes.js';

/**
 * Tasks between members of a project (the "data plane" in
 * docs/a2a-design.md), stored as A2A v1.0 Task objects (src/A2ATypes.ts) so
 * an A2A protocol binding can serve them as they are.
 *
 * Every iterm-mcp process on the machine (one per Claude Code pane, one
 * shared by all opencode sessions) reads and writes the same files under
 * $ITERM_MCP_HOME/projects/<projectId>/:
 *
 * - tasks/<taskId>.json   one A2A Task per file, replaced atomically (tmp + rename)
 * - tasks.lock/           a mkdir lock (stale after ~10 s) around id allocation,
 *                         task writes and event-log appends, so concurrent
 *                         processes never collide on a task id or an event seq
 * - a2a-log.md            the human-readable team log (one line per change),
 *                         for a `tail -f` pane
 * - events.jsonl          the existing EventLog: every change appends a
 *                         `task.updated` event (TaskEventData)
 *
 * Ids: tasks created here get 'T-<n>' (n counts up per project). Ids are
 * opaque strings everywhere else: a task mirrored from a remote A2A agent
 * keeps that agent's id. Message and artifact ids are UUIDs
 * (crypto.randomUUID()). Timestamps are ISO 8601 UTC with 'Z'.
 *
 * The store does not decide who may do what; the tools do (docs/a2a-design.md,
 * "Tools"). It does reject changes to a task in a terminal state, except the
 * monitor's stalled flags.
 *
 * CONTRACT: the exported types and the method signatures below are shared by
 * the task-store, task-tools, task-monitor and task-docs workers. Change them
 * only through the orchestrator.
 */

/** Content for a new message: plain text, or A2A parts. */
export type MessageContent = string | Part[];

/** An artifact to attach. artifactId is generated if missing. */
export type ArtifactInput = Omit<Artifact, 'artifactId'> & { artifactId?: string };

export interface CreateTaskInput {
  from: string;
  to: string;
  /** Absent for a remote (non-pane) member. */
  toSessionId?: string;
  /** The brief. Becomes history[0], role ROLE_USER. */
  message: MessageContent;
  /** Defaults to a new UUID. */
  contextId?: string;
  referenceTaskIds?: string[];
}

export interface UpdateTaskInput {
  /** Who makes the change: a member label, or 'system'. */
  by: string;
  state?: TaskState;
  /**
   * Appended to history. Role is ROLE_AGENT if `by` is the assignee, else
   * ROLE_USER. If `state` changes too, the same message is also the new
   * status.message.
   */
  message?: MessageContent;
  artifacts?: ArtifactInput[];
  /** Monitor only. Any other update clears both flags. */
  stalled?: boolean;
  stallNudged?: boolean;
}

export interface TaskFilter {
  from?: string;
  to?: string;
  states?: TaskState[];
  ids?: string[];
  contextId?: string;
  /** Only tasks whose status.timestamp is at or after this (A2A ListTasks statusTimestampAfter). */
  statusTimestampAfter?: string;
}

/** Data of the `task.updated` event written to the project's EventLog on every create and update. */
export interface TaskEventData {
  projectId: string;
  taskId: string;
  contextId: string;
  /** The task's status after the change (A2A TaskStatusUpdateEvent.status). */
  status: { state: TaskState; timestamp: string };
  from: string;
  to: string;
  /** Who made this change. */
  by: string;
  /** First line of the message this change added, cut to ~120 chars. */
  summary?: string;
  /** artifactIds and names added by this change. */
  artifacts?: Array<{ artifactId: string; name?: string }>;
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

  /** Creates a task in TASK_STATE_SUBMITTED with the next free 'T-<n>' id. Writes the log line and a task.updated event. */
  create(projectId: string, input: CreateTaskInput): Task {
    throw new Error('not implemented');
  }

  get(projectId: string, taskId: string): Task | undefined {
    throw new Error('not implemented');
  }

  /** Most recently updated first (A2A ListTasks order). */
  list(projectId: string, filter?: TaskFilter): Task[] {
    throw new Error('not implemented');
  }

  /**
   * Applies the change under the project lock, sets status.timestamp when the
   * state changes, clears stalled/stallNudged unless the input sets them,
   * writes the log line and a task.updated event. Throws if the task doesn't
   * exist, or is terminal and the change is more than the stalled flags.
   */
  update(projectId: string, taskId: string, input: UpdateTaskInput): Task {
    throw new Error('not implemented');
  }
}
