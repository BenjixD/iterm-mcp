/**
 * Shared interfaces for A2A phase 2 (docs/a2a-phase2.md): the daemon, which
 * serves the A2A JSON-RPC binding, and the remote gateway, which talks to
 * remote A2A agents as a client and keeps mirrored R-<n> tasks up to date.
 *
 * Ownership: a2a-server implements the daemon side (daemon.ts, server.ts,
 * daemonClient.ts, tokens.ts, visibility.ts, servedCard.ts); a2a-client
 * implements RemoteGateway (remote.ts, client.ts, follower.ts, keychain.ts).
 * Change this file only through the orchestrator.
 */

/** Turns phase 2 on (with ITERM_MCP_A2A=1): the daemon may be started and remote members used. */
export function a2aHttpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ITERM_MCP_A2A === '1' && env.ITERM_MCP_A2A_HTTP === '1';
}

/**
 * $ITERM_MCP_HOME/a2a/daemon.json, written by the daemon with mode 0600.
 * A process that finds it with a dead pid starts a new daemon.
 */
export interface DaemonInfo {
  pid: number;
  port: number;
  /** ISO 8601. */
  startedAt: string;
  /** Bearer token for the /_admin/* endpoints; only the same user can read the file. */
  adminToken: string;
}

/** Base URL of a member's A2A endpoint: http://127.0.0.1:<port>/p/<projectId>/agents/<label>/ */
export function memberHttpUrl(port: number, projectId: string, label: string): string {
  return `http://127.0.0.1:${port}/p/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(label)}/`;
}

/**
 * Admin endpoints on the daemon (loopback, `Authorization: Bearer
 * <adminToken>`, JSON in and out). iterm-mcp processes call them through
 * daemonClient.ts; the daemon routes them to its RemoteGateway.
 *
 * POST /_admin/ping                -> { ok: true, pid }
 * POST /_admin/remote/send         RemoteSendInput   -> RemoteSendResult
 * POST /_admin/remote/reply        RemoteReplyInput  -> { ok: true }
 * POST /_admin/remote/cancel       RemoteCancelInput -> { ok: true }
 * POST /_admin/remote/refresh-card { projectId, label } -> { ok: true }
 * Errors: HTTP 4xx/5xx with { error: string, a2aError?: A2AErrorName }.
 */
export interface RemoteSendInput {
  projectId: string;
  /** Sender's member label (resolved by the calling tool, never from the model). */
  from: string;
  /** The remote member's label. */
  to: string;
  message: string;
  contextId?: string;
}

export interface RemoteSendResult {
  /** The local mirrored id, R-<n>. */
  taskId: string;
  remoteTaskId: string;
}

export interface RemoteReplyInput {
  projectId: string;
  from: string;
  /** Local R-<n> id. */
  taskId: string;
  message: string;
}

export interface RemoteCancelInput {
  projectId: string;
  from: string;
  taskId: string;
  reason?: string;
}

/**
 * Implemented by a2a-client (remote.ts, `createRemoteGateway`), hosted by the
 * daemon. It sends to remote agents, mirrors their tasks into the TaskStore
 * as R-<n> (writing every change with TaskStore.update so task.updated events
 * flow as for panes), and follows them (SSE if the card says streaming, else
 * polling).
 */
export interface RemoteGateway {
  send(input: RemoteSendInput): Promise<RemoteSendResult>;
  reply(input: RemoteReplyInput): Promise<void>;
  cancel(input: RemoteCancelInput): Promise<void>;
  refreshCard(projectId: string, label: string): Promise<void>;
  /** Called at daemon start: resume following every open R-<n> task of every project. */
  resume(): Promise<void>;
  /** Number of tasks being followed (the daemon stays up while this is > 0). */
  following(): number;
  stop(): Promise<void>;
}

export interface RemoteGatewayDeps {
  /** $ITERM_MCP_HOME */
  home: string;
  now?: () => number;
  /** Outbound fetch (tests inject a fake remote). */
  fetch?: typeof fetch;
}

export type CreateRemoteGateway = (deps: RemoteGatewayDeps) => RemoteGateway;

/* ---- Every member speaks A2A (docs/a2a-local.md) ---- */

/** The executor API endpoint of a member: JSON-RPC 2.0, Bearer <member token>. */
export function memberExecutorUrl(port: number, projectId: string, label: string): string {
  return `http://127.0.0.1:${port}/_agent/p/${encodeURIComponent(projectId)}/${encodeURIComponent(label)}/`;
}

export const EXECUTOR_METHODS = ['agent/getTask', 'agent/listTasks', 'agent/updateTask', 'agent/wait'] as const;
export type ExecutorMethod = (typeof EXECUTOR_METHODS)[number];

/** Short state names, as the task_* tools use them. */
export type ExecutorState = 'submitted' | 'working' | 'input-required' | 'auth-required' | 'completed' | 'failed' | 'canceled' | 'rejected';

export interface ExecutorGetTaskParams { id: string; historyLength?: number }

/** Same filters and paging as task_list (docs/a2a-binding.md). */
export interface ExecutorListTasksParams {
  contextId?: string;
  state?: ExecutorState;
  from?: string;
  to?: string;
  statusTimestampAfter?: string;
  pageSize?: number;
  pageToken?: string;
  historyLength?: number;
  includeArtifacts?: boolean;
}

export interface ExecutorUpdateTaskParams {
  id: string;
  state?: Extract<ExecutorState, 'working' | 'input-required' | 'auth-required' | 'completed' | 'failed' | 'rejected'>;
  message?: string;
  artifacts?: Array<{ name: string; description?: string; text?: string; url?: string; data?: unknown }>;
}

export interface ExecutorWaitParams {
  taskIds?: string[];
  returnWhen?: 'any' | 'all';
  timeoutSeconds?: number;
  cursor?: string;
}
/* Results: agent/getTask returns the task_get view, agent/listTasks the
   task_list result, agent/updateTask the task_update result and agent/wait
   the task_wait result, all exactly as the task_* tools return them today. */
