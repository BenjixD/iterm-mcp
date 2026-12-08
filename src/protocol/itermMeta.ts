import type { Task } from './types.js';

/**
 * iterm-mcp's own fields on A2A tasks and messages. They live under
 * `metadata[TEAM_EXTENSION_URI]`, so a plain A2A client ignores them.
 */

/** The team extension (A2A 4.6): declared in every Agent Card, listed in `extensions` of every Message we write. */
export const TEAM_EXTENSION_URI = 'https://github.com/BenjixD/iterm-mcp/a2a/extensions/team/v1';

/** What iterm-mcp keeps in `task.metadata[TEAM_EXTENSION_URI]`. */
export interface ItermTaskMeta {
  projectId: string;
  /** Sender's member label ('orchestrator', 'p1', …). */
  from: string;
  /** Assignee's member label. */
  to: string;
  /** Assignee's iTerm pane, for nudges and the monitor. Absent for a remote (non-pane) member. */
  toSessionId?: string;
  /** ISO 8601 UTC. */
  createdAt: string;
  /** The monitor saw the assignee's pane go quiet without updating the task. Cleared by any update. */
  stalled?: boolean;
  /** The monitor already nudged the assignee about it. Cleared by any update. */
  stallNudged?: boolean;
  /** Set on a task mirrored from a remote A2A agent (local id R-<n>): where it lives there. */
  remote?: { label: string; taskId: string; contextId?: string; cardUrl: string };
}

/** What iterm-mcp keeps in `message.metadata[TEAM_EXTENSION_URI]`. */
export interface ItermMessageMeta {
  /** Member label of the writer, or 'system' for the server's own notes. */
  from: string;
}

export function itermMeta(task: Task): ItermTaskMeta {
  return task.metadata?.[TEAM_EXTENSION_URI] as ItermTaskMeta;
}
