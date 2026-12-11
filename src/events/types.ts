import type { TaskState } from '../protocol/index.js';
import { BLOCKED_ON_PERSON, type PaneStatus } from '../terminal/index.js';

/**
 * What the two kinds of events in a project's event log carry (EventLog stores
 * them, Events serves them, TaskStore and WorkerMonitor write them).
 */

/** Why a worker.attention event was raised. */
export const ATTENTION_KINDS = [...BLOCKED_ON_PERSON, 'stopped', 'stalled', 'unread', 'retired', 'retire-blocked'] as const;
type AttentionKind = (typeof ATTENTION_KINDS)[number];

/** Data of a `worker.attention` event. */
export interface WorkerEventData {
  projectId: string;
  label: string;
  sessionId: string;
  /** What happened. */
  kind: AttentionKind;
  /** The pane's status when it was seen; 'remote' for a remote agent, which has no pane. */
  state: PaneStatus | 'remote';
  /** Why the pane is in this state, or the prompt it shows (for stalled: the task id; for unread: the ids of the unread tasks; for retired and retire-blocked: what happened and what to do). */
  reason?: string;
  /** For kind "unread": the ids of the tasks the worker has not read (also listed in `reason`, for people). */
  taskIds?: string[];
  /** For kind "retired": the branch the worker worked on and the pull request it named. */
  branch?: string;
  pr?: string;
  /** Always "confirmed": seen on two polls in a row. */
  confidence: 'confirmed';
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
