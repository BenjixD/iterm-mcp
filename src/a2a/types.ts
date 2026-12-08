/**
 * The A2A v1.0 data model (https://a2a-protocol.org/v1.0.0/specification,
 * section 4.1), as its JSON serialization: camelCase fields, enums as their
 * proto names (TASK_STATE_*, ROLE_*), timestamps as ISO 8601 UTC with 'Z',
 * no `kind` discriminators (v1.0 removed them).
 *
 * Tasks are stored in exactly these shapes, so an A2A protocol binding
 * (JSON-RPC/HTTP) can serve them without conversion. Anything iterm-mcp
 * needs beyond the spec goes under `metadata[TEAM_EXTENSION_URI]`.
 *
 * Change these types only to follow the spec.
 */

export const A2A_PROTOCOL_VERSION = '1.0';

export const TASK_STATES = [
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_AUTH_REQUIRED',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const TERMINAL_STATES: readonly TaskState[] = [
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
];

/** States where the task waits on the client (the sender) before it can go on. */
const INTERRUPTED_STATES: readonly TaskState[] = ['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED'];

/** Completed, failed, canceled or rejected: nothing more happens to the task. */
export const isTerminalState = (state: TaskState | undefined): boolean => state !== undefined && TERMINAL_STATES.includes(state);

/** Waiting on the client (the sender): input or auth required. */
export const isInterruptedState = (state: TaskState): boolean => INTERRUPTED_STATES.includes(state);

export type Role = 'ROLE_USER' | 'ROLE_AGENT';

/** A Part has exactly one of these. */
export const PART_FIELDS = ['text', 'raw', 'url', 'data'] as const;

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

/**
 * The iterm-mcp team extension (A2A 4.6): declared in every member's Agent
 * Card, listed in `extensions` on every Message we write, and the key under
 * Task/Message metadata for iterm-mcp's own fields (ItermTaskMeta, ItermMessageMeta).
 */
export const TEAM_EXTENSION_URI = 'https://github.com/BenjixD/iterm-mcp/a2a/extensions/team/v1';

/** A member's interface URL in its stored Agent Card (the daemon serves the HTTP URL instead). */
export function memberInterfaceUrl(projectId: string, label: string): string {
  return `iterm-mcp://${encodeURIComponent(projectId)}/agents/${encodeURIComponent(label)}`;
}

/** A2A 4.4.6 */
export interface AgentInterface {
  url: string;
  protocolBinding: string;
  protocolVersion: string;
  tenant?: string;
}

/** A2A 4.4.4 */
interface AgentExtension {
  uri?: string;
  description?: string;
  required?: boolean;
  params?: Record<string, unknown>;
}

/** A2A 4.4.3 */
interface AgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  extensions?: AgentExtension[];
  extendedAgentCard?: boolean;
}

/** A2A 4.4.5. `tags` must have at least one entry. */
export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

/** A2A 4.4.2 */
interface AgentProvider {
  url: string;
  organization: string;
}

/**
 * A2A 4.4.1. Required arrays (supportedInterfaces, defaultInputModes,
 * defaultOutputModes, skills) must have at least one entry. Security fields
 * are left out (the daemon adds them to the card it serves).
 */
export interface AgentCard {
  name: string;
  description: string;
  supportedInterfaces: AgentInterface[];
  provider?: AgentProvider;
  version: string;
  documentationUrl?: string;
  capabilities: AgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  iconUrl?: string;
  securitySchemes?: Record<string, SecurityScheme>;
  securityRequirements?: SecurityRequirement[];
}

/** A2A 4.5.3 */
interface HTTPAuthSecurityScheme {
  /** e.g. "Bearer". */
  scheme: string;
  bearerFormat?: string;
  description?: string;
}

/** A2A 4.5.2 */
interface APIKeySecurityScheme {
  location: 'query' | 'header' | 'cookie';
  name: string;
  description?: string;
}

/** A2A 4.5.1: exactly one member is set (only the schemes iterm-mcp uses are typed). */
export interface SecurityScheme {
  httpAuthSecurityScheme?: HTTPAuthSecurityScheme;
  apiKeySecurityScheme?: APIKeySecurityScheme;
}

/** e.g. { schemes: { bearer: { list: [] } } } */
export interface SecurityRequirement {
  schemes: Record<string, { list: string[] }>;
}

/** The standard JSON-RPC binding's protocolBinding value (A2A 5.3, 9). */
export const JSONRPC_BINDING = 'JSONRPC';

/** A2A 3.2.2 */
interface SendMessageConfiguration {
  acceptedOutputModes?: string[];
  historyLength?: number;
  /** Default false: wait until the task is terminal or interrupted. */
  returnImmediately?: boolean;
}

/** A2A 3.2.1 */
export interface SendMessageRequest {
  tenant?: string;
  message: Message;
  configuration?: SendMessageConfiguration;
  metadata?: Record<string, unknown>;
}

/** A2A 3.2.3: exactly one member is set. Also the shape of each SSE event's data. */
export interface StreamResponse {
  task?: Task;
  message?: Message;
  statusUpdate?: TaskStatusUpdateEvent;
  artifactUpdate?: TaskArtifactUpdateEvent;
}

/** A2A 5.4: JSON-RPC error codes. */
export const A2A_ERROR_CODES = {
  TaskNotFoundError: -32001,
  TaskNotCancelableError: -32002,
  PushNotificationNotSupportedError: -32003,
  UnsupportedOperationError: -32004,
  ContentTypeNotSupportedError: -32005,
  InvalidAgentResponseError: -32006,
  ExtendedAgentCardNotConfiguredError: -32007,
  ExtensionSupportRequiredError: -32008,
  VersionNotSupportedError: -32009,
} as const;
export type A2AErrorName = keyof typeof A2A_ERROR_CODES;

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

/** Friendly state names the MCP tools accept and show; the store only holds TaskState. */
export type TaskStateName =
  | 'submitted' | 'working' | 'input-required' | 'auth-required'
  | 'completed' | 'failed' | 'canceled' | 'rejected';

export function toTaskState(name: TaskStateName): TaskState {
  return `TASK_STATE_${name.toUpperCase().replace('-', '_')}` as TaskState;
}

export function toTaskStateName(state: TaskState): TaskStateName {
  return state.slice('TASK_STATE_'.length).toLowerCase().replace('_', '-') as TaskStateName;
}

export const TASK_STATE_NAMES: readonly TaskStateName[] = TASK_STATES.map(toTaskStateName);

export function itermMeta(task: Task): ItermTaskMeta {
  return task.metadata?.[TEAM_EXTENSION_URI] as ItermTaskMeta;
}

/** The text parts of a message, joined with newlines. */
export function messageText(message: Pick<Message, 'parts'> | undefined): string {
  return (message?.parts ?? []).filter(p => typeof p.text === 'string').map(p => p.text).join('\n');
}
