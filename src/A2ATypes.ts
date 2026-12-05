/**
 * The A2A v1.0 data model (https://a2a-protocol.org/v1.0.0/specification,
 * section 4.1), as its JSON serialization: camelCase fields, enums as their
 * proto names (TASK_STATE_*, ROLE_*), timestamps as ISO 8601 UTC with 'Z',
 * no `kind` discriminators (v1.0 removed them).
 *
 * Tasks are stored in exactly these shapes, so an A2A protocol binding
 * (JSON-RPC/HTTP) can serve them without conversion. Anything iterm-mcp
 * needs beyond the spec goes under `metadata[ITERM_META]`.
 *
 * CONTRACT: shared by every worker on the A2A project. Change only through the
 * orchestrator, and only to follow the spec.
 */

export const A2A_PROTOCOL_VERSION = '1.0';

export type TaskState =
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_AUTH_REQUIRED'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_REJECTED';

export const TERMINAL_STATES: readonly TaskState[] = [
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
];

/** States where the task waits on the client (the sender) before it can go on. */
export const INTERRUPTED_STATES: readonly TaskState[] = ['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED'];

export type Role = 'ROLE_USER' | 'ROLE_AGENT';

/** Exactly one of text, raw, url, data. */
export interface Part {
  text?: string;
  /** base64 */
  raw?: string;
  url?: string;
  data?: unknown;
  filename?: string;
  mediaType?: string;
  metadata?: Record<string, unknown>;
}

export interface Message {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: Role;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}

export interface TaskStatus {
  state: TaskState;
  message?: Message;
  /** ISO 8601 UTC, e.g. 2026-12-05T10:30:00.000Z */
  timestamp?: string;
}

export interface Artifact {
  /** Unique within the task. */
  artifactId: string;
  name?: string;
  description?: string;
  /** At least one. */
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
}

export interface Task {
  id: string;
  contextId?: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: Message[];
  metadata?: Record<string, unknown>;
}

/** A2A 4.2.1 */
export interface TaskStatusUpdateEvent {
  taskId: string;
  contextId: string;
  status: TaskStatus;
  metadata?: Record<string, unknown>;
}

/** A2A 4.2.2 */
export interface TaskArtifactUpdateEvent {
  taskId: string;
  contextId: string;
  artifact: Artifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: Record<string, unknown>;
}

/** Key under Task/Message metadata for iterm-mcp's own fields. */
export const ITERM_META = 'iterm-mcp';

/** What iterm-mcp keeps in `task.metadata[ITERM_META]`. */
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
}

/** What iterm-mcp keeps in `message.metadata[ITERM_META]`. */
export interface ItermMessageMeta {
  /** Member label of the writer, or 'system' for the server's own notes. */
  from: string;
}

/** Friendly state names the MCP tools accept and show; the store only holds TaskState. */
export type ShortState =
  | 'submitted' | 'working' | 'input-required' | 'auth-required'
  | 'completed' | 'failed' | 'canceled' | 'rejected';

export function toTaskState(s: ShortState): TaskState {
  return `TASK_STATE_${s.toUpperCase().replace('-', '_')}` as TaskState;
}

export function toShortState(s: TaskState): ShortState {
  return s.slice('TASK_STATE_'.length).toLowerCase().replace('_', '-') as ShortState;
}

export function itermMeta(task: Task): ItermTaskMeta {
  return task.metadata?.[ITERM_META] as ItermTaskMeta;
}

/** The text parts of a message, joined with newlines. */
export function messageText(message: Message | undefined): string {
  return (message?.parts ?? []).filter(p => typeof p.text === 'string').map(p => p.text).join('\n');
}
