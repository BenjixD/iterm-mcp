import type { ServerResponse } from 'node:http';
import { ORCHESTRATOR_LABEL } from '../shared/ids.js';
import type { Project, ProjectSession } from '../projects/types.js';
import type TaskService from '../tasks/TaskService.js';
import type { NudgeResult } from '../tasks/TaskService.js';
import type { Caller } from '../tasks/types.js';
import { PART_FIELDS, Part, TASK_STATES, Task, TaskState, isTerminalState, messageText, toTaskStateName } from './types.js';
import type { RemoteGateway } from './contracts.js';
import { sendJson } from './http.js';
import { RPC_CODES, RpcError, RpcRequest, a2aError, invalidParams, rpcResult } from './jsonrpc.js';
import { StreamDeps, holdUntilSettled, openSse, streamTask } from './sse.js';
import { stripTask } from './visibility.js';

/**
 * The A2A JSON-RPC methods (SendMessage, GetTask, ListTasks, CancelTask,
 * SubscribeToTask, ...) for a caller that server.ts has already
 * authenticated. Checking the request's params and answering it is the job
 * here; routing and tokens are not.
 */

const PUSH_METHODS = ['CreateTaskPushNotificationConfig', 'GetTaskPushNotificationConfig', 'ListTaskPushNotificationConfigs', 'DeleteTaskPushNotificationConfig'];

type Params = Record<string, unknown>;

const isTaskState = (value: string): value is TaskState => (TASK_STATES as readonly string[]).includes(value);

/** One authenticated JSON-RPC request. */
export interface MethodContext {
  project: Project;
  caller: Caller;
  /** The caller is a local member (orchestrator, agent or shell), not a remote agent. */
  local: boolean;
  /** The member the URL names. */
  assignee: string;
  request: RpcRequest;
  params: Params;
  res: ServerResponse;
  signal: AbortSignal;
}

export interface MethodDeps {
  service: TaskService;
  gateway?: RemoteGateway;
  streamDeps: StreamDeps;
  /** How long SendMessage holds a request until the task settles. */
  holdMs: number;
}

/** The member `label` of the project: the orchestrator (a string) or a session. */
export function findMember(project: Project, label: string): ProjectSession | typeof ORCHESTRATOR_LABEL | undefined {
  return label === ORCHESTRATOR_LABEL ? ORCHESTRATOR_LABEL : project.sessions.find(s => s.label === label);
}

function textParam(params: Params, name: string): string {
  const value = params[name];
  if (typeof value !== 'string' || value === '') throw invalidParams(`${name} is required`);
  return value;
}

function countParam(params: Params, name: string): number | undefined {
  const value = params[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw invalidParams(`${name} must be a whole number, 0 or more`);
  return value;
}

function readParts(value: unknown): Part[] {
  if (!Array.isArray(value) || value.length === 0) throw invalidParams('message.parts: at least one part is required');
  return value.map((raw, i) => {
    const part = raw as Part | null;
    if (!part || typeof part !== 'object') throw invalidParams(`message.parts[${i}] must be an object`);
    const set = PART_FIELDS.filter(field => part[field] !== undefined);
    if (set.length !== 1) throw invalidParams(`message.parts[${i}] needs exactly one of text, raw, url, data`);
    if (set[0] !== 'data' && typeof part[set[0]] !== 'string') throw invalidParams(`message.parts[${i}].${set[0]} must be a string`);
    return {
      [set[0]]: part[set[0]],
      ...(typeof part.filename === 'string' ? { filename: part.filename } : {}),
      ...(typeof part.mediaType === 'string' ? { mediaType: part.mediaType } : {}),
      ...(part.metadata && typeof part.metadata === 'object' ? { metadata: part.metadata } : {}),
    } as Part;
  });
}

/** The checked fields of a SendMessage request. */
interface SendRequest {
  parts: Part[];
  /** The task the message continues; absent for a new task. */
  taskId?: string;
  contextId?: string;
  historyLength?: number;
  returnImmediately: boolean;
}

function parseSendRequest(params: Params): SendRequest {
  const message = params.message as Params | undefined;
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw invalidParams('message is required');
  if (typeof message.messageId !== 'string' || message.messageId === '') throw invalidParams('message.messageId is required');
  if (message.role !== 'ROLE_USER') throw invalidParams('message.role must be ROLE_USER');
  const parts = readParts(message.parts);
  const config = (params.configuration ?? {}) as Params;
  if (typeof config !== 'object' || Array.isArray(config)) throw invalidParams('configuration must be an object');
  const historyLength = countParam(config, 'historyLength');
  if (config.returnImmediately !== undefined && typeof config.returnImmediately !== 'boolean') throw invalidParams('configuration.returnImmediately must be true or false');
  return {
    parts,
    taskId: typeof message.taskId === 'string' && message.taskId !== '' ? message.taskId : undefined,
    contextId: typeof message.contextId === 'string' && message.contextId !== '' ? message.contextId : undefined,
    historyLength,
    returnImmediately: config.returnImmediately === true,
  };
}

/** Runs the method of `ctx.request` and answers it on `ctx.res`. */
export function createMethods(deps: MethodDeps): (ctx: MethodContext) => Promise<void> {
  const { service, gateway, streamDeps, holdMs } = deps;

  async function dispatch(ctx: MethodContext): Promise<void> {
    const { request, res } = ctx;
    const reply = (result: unknown) => sendJson(res, 200, rpcResult(request.id, result));
    switch (request.method) {
      case 'SendMessage': return reply(await sendMessage(ctx, false));
      case 'SendStreamingMessage': return void (await sendMessage(ctx, true));
      case 'GetTask': return reply(getTask(ctx));
      case 'ListTasks': return reply(listTasks(ctx));
      case 'CancelTask': return reply(await cancelTask(ctx));
      case 'SubscribeToTask': return subscribe(ctx);
      case 'GetExtendedAgentCard':
        throw a2aError('UnsupportedOperationError', 'This agent has no extended Agent Card (its card declares extendedAgentCard: false)');
      default:
        if (PUSH_METHODS.includes(request.method)) throw a2aError('PushNotificationNotSupportedError', 'Push notifications are not supported; use SubscribeToTask or poll with GetTask');
        throw new RpcError(RPC_CODES.MethodNotFound, `Method not found: ${request.method}`);
    }
  }

  /** A task the caller may see, else TaskNotFoundError (the same answer for a task that exists but is not theirs). */
  function visibleTask(ctx: MethodContext, taskId: string): Task {
    const task = service.store.get(ctx.project.id, taskId);
    if (!task || !service.canSee(ctx.caller, task)) throw a2aError('TaskNotFoundError', `Task ${taskId} not found`, { taskId });
    return task;
  }

  /** Gives the message to the assignee as a new task, or adds it to the task it names. */
  async function submit(ctx: MethodContext, request: SendRequest): Promise<{ task: Task; nudge: NudgeResult }> {
    const { caller, assignee, project } = ctx;
    const { parts, contextId, taskId } = request;
    if (taskId) {
      const known = visibleTask(ctx, taskId);
      if (contextId && known.contextId && contextId !== known.contextId) throw invalidParams(`message.contextId ${contextId} does not match the task's context`);
      return service.replyTo(caller, taskId, parts);
    }
    const member = findMember(project, assignee);
    if (typeof member === 'object' && member.kind === 'remote') {
      if (!member.remote?.cardUrl || !gateway) throw invalidParams(`${assignee} is a remote member that can't be given tasks`);
      const text = messageText({ parts });
      if (!text) throw invalidParams('Only text parts can be forwarded to a remote member');
      const sent = await gateway.send({ projectId: project.id, from: caller.label, to: assignee, message: text, ...(contextId ? { contextId } : {}) });
      const mirrored = service.store.get(project.id, sent.taskId);
      if (!mirrored) throw new RpcError(RPC_CODES.InternalError, 'Internal error');
      return { task: mirrored, nudge: { nudged: false } };
    }
    const { task, ...nudge } = await service.sendOne(caller, assignee, parts, contextId);
    if (!task) throw invalidParams(nudge.error ?? 'The task could not be created');
    return { task, nudge };
  }

  async function sendMessage(ctx: MethodContext, streaming: boolean): Promise<unknown> {
    const request = parseSendRequest(ctx.params);
    const { historyLength } = request;
    const { project, signal } = ctx;
    let { task, nudge } = await submit(ctx, request);

    if (streaming) {
      openSse(ctx.res);
      await streamTask(streamDeps, ctx.res, ctx.request.id, project.id, task.id, signal, historyLength);
      ctx.res.end();
      return undefined;
    }
    if (!request.returnImmediately) {
      const settled = await holdUntilSettled(streamDeps, project.id, task.id, holdMs, signal);
      if (settled) task = settled;
    }
    return { task: stripTask(task, historyLength), ...(ctx.local ? { nudge } : {}) };
  }

  function getTask(ctx: MethodContext): Task {
    const task = visibleTask(ctx, textParam(ctx.params, 'id'));
    return stripTask(task, countParam(ctx.params, 'historyLength'));
  }

  function listTasks(ctx: MethodContext): unknown {
    const { params } = ctx;
    const status = params.status;
    if (status !== undefined && status !== null && status !== '' && status !== 'TASK_STATE_UNSPECIFIED' && (typeof status !== 'string' || !isTaskState(status))) {
      throw invalidParams(`status must be one of ${TASK_STATES.join(', ')}`);
    }
    const args: Params = {};
    for (const key of ['contextId', 'statusTimestampAfter', 'pageToken', 'includeArtifacts']) if (params[key] !== undefined && params[key] !== null && params[key] !== '') args[key] = params[key];
    if (typeof status === 'string' && isTaskState(status)) args.state = toTaskStateName(status);
    if (params.pageSize !== undefined && params.pageSize !== null && params.pageSize !== 0) args.pageSize = params.pageSize;
    const historyLength = countParam(params, 'historyLength');
    if (historyLength !== undefined) args.historyLength = historyLength;
    const page = service.listFor(ctx.caller, args);
    return {
      tasks: page.tasks.map(t => {
        const { artifacts, ...rest } = stripTask(t, page.historyLength);
        return page.includeArtifacts && artifacts ? { ...rest, artifacts } : rest;
      }),
      nextPageToken: page.nextPageToken,
      pageSize: page.pageSize,
      totalSize: page.totalSize,
    };
  }

  async function cancelTask(ctx: MethodContext): Promise<Task & { nudge?: NudgeResult }> {
    const id = textParam(ctx.params, 'id');
    visibleTask(ctx, id);
    const metadata = ctx.params.metadata;
    const reason = metadata && typeof metadata === 'object' && typeof (metadata as Params).reason === 'string' && (metadata as Params).reason !== '' ? (metadata as Params).reason as string : undefined;
    const { task, nudge } = await service.cancelAs(ctx.caller, id, reason);
    return { ...stripTask(task), ...(ctx.local ? { nudge } : {}) };
  }

  async function subscribe(ctx: MethodContext): Promise<void> {
    const id = textParam(ctx.params, 'id');
    const task = visibleTask(ctx, id);
    if (isTerminalState(task.status.state)) {
      throw a2aError('UnsupportedOperationError', `Task ${id} is already ${toTaskStateName(task.status.state)}; subscribe to a task that is still open`, { taskId: id });
    }
    openSse(ctx.res);
    await streamTask(streamDeps, ctx.res, ctx.request.id, ctx.project.id, id, ctx.signal);
    ctx.res.end();
  }

  return dispatch;
}
