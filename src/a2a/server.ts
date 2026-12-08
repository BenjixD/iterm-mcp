import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { AddressInfo } from 'node:net';
import { buildAgentCard, cardRelativePath, ORCHESTRATOR_LABEL } from '../AgentCard.js';
import type TaskService from './TaskService.js';
import type { Caller, NudgeResult } from './TaskService.js';
import type { Project, ProjectSession } from '../ProjectStore.js';
import { A2A_ERROR_CODES, A2A_PROTOCOL_VERSION, A2AErrorName, AgentCard, Part, Task, TaskState, TERMINAL_STATES, toShortState } from '../A2ATypes.js';
import type { RemoteGateway } from './contracts.js';
import { RPC_CODES, RpcError, RpcId, RpcRequest, a2aError, invalidParams, parseRequest, rpcFailure, rpcResult, toRpcError } from './jsonrpc.js';
import { StreamDeps, holdUntilSettled, openSse, streamTask } from './sse.js';
import { servedCard } from './servedCard.js';
import { TokenStore } from './tokens.js';
import type { TokenCheck } from './tokens.js';
import { isExecutorMethod, runExecutor } from './executor.js';
import { stripTask } from './visibility.js';

/**
 * The A2A JSON-RPC binding over HTTP (docs/a2a-phase2.md, section 2), on
 * node:http. One server serves every member of every project:
 *
 *   GET  /p/<projectId>/agents/<label>/.well-known/agent-card.json   public
 *   POST /p/<projectId>/agents/<label>/                              A2A JSON-RPC, bearer token of any member
 *   POST /_agent/p/<projectId>/<label>/                              executor API, bearer token of <label>
 *   POST /_admin/...                                                 daemon admin token
 *
 * The token decides the sender (tokens.ts); on the A2A endpoint the URL's
 * label is the recipient. Tasks live in the TaskStore, and the rules of
 * TaskService decide who may do what, so every caller, a remote agent or a
 * pane, is held to the same rules.
 */

export interface A2AServerDeps {
  /** $ITERM_MCP_HOME */
  home: string;
  service: TaskService;
  gateway?: RemoteGateway;
  /** Bearer token for /_admin/*. */
  adminToken: string;
  tokens?: TokenStore;
  /** How often blocking requests and streams look for changes, and open requests are checked against their token. Default 500. */
  pollMs?: number;
  /** How long SendMessage holds a request. Default 10 minutes. */
  holdMs?: number;
  /** Comment line on idle streams. Default 15 s. */
  keepAliveMs?: number;
  /** Requests served at once (streams and held requests count); more get 503. Default 256. */
  maxOpen?: number;
}

export interface A2AServer {
  /** Starts on `port` (0: any free one) on the loopback interface. Returns the port. */
  listen(port: number): Promise<number>;
  close(): Promise<void>;
  /** Open event streams and requests held until a task settles. */
  busy(): number;
  readonly port: number;
}

const MAX_BODY = 1024 * 1024;
export const DEFAULT_HOLD_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_OPEN = 256;
const HOST = '127.0.0.1';

const PUSH_METHODS = ['CreateTaskPushNotificationConfig', 'GetTaskPushNotificationConfig', 'ListTaskPushNotificationConfigs', 'DeleteTaskPushNotificationConfig'];
const STATES: readonly string[] = ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED', 'TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'];

type Params = Record<string, unknown>;

interface Ctx {
  project: Project;
  caller: Caller;
  /** The caller is a local member (orchestrator, agent or shell), not a remote agent. */
  local: boolean;
  /** The member the URL names. */
  target: string;
  request: RpcRequest;
  params: Params;
  res: ServerResponse;
  signal: AbortSignal;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

const bearer = (req: IncomingMessage) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];

interface OpenRequest {
  projectId: string;
  token: string;
  res: ServerResponse;
  controller: AbortController;
}

function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function member(project: Project, label: string): ProjectSession | typeof ORCHESTRATOR_LABEL | undefined {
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

const PART_FIELDS = ['text', 'raw', 'url', 'data'] as const;

function readParts(value: unknown): Part[] {
  if (!Array.isArray(value) || value.length === 0) throw invalidParams('message.parts: at least one part is required');
  return value.map((raw, i) => {
    const p = raw as Part | null;
    if (!p || typeof p !== 'object') throw invalidParams(`message.parts[${i}] must be an object`);
    const set = PART_FIELDS.filter(f => p[f] !== undefined);
    if (set.length !== 1) throw invalidParams(`message.parts[${i}] needs exactly one of text, raw, url, data`);
    if (set[0] !== 'data' && typeof p[set[0]] !== 'string') throw invalidParams(`message.parts[${i}].${set[0]} must be a string`);
    return {
      [set[0]]: p[set[0]],
      ...(typeof p.filename === 'string' ? { filename: p.filename } : {}),
      ...(typeof p.mediaType === 'string' ? { mediaType: p.mediaType } : {}),
      ...(p.metadata && typeof p.metadata === 'object' ? { metadata: p.metadata } : {}),
    } as Part;
  });
}

export function createA2AServer(deps: A2AServerDeps): A2AServer {
  const service = deps.service;
  const home = deps.home;
  const tokens = deps.tokens ?? new TokenStore(home);
  const holdMs = deps.holdMs ?? DEFAULT_HOLD_MS;
  const maxOpen = deps.maxOpen ?? DEFAULT_MAX_OPEN;
  const streamDeps: StreamDeps = { store: service.store, events: service.events, home, pollMs: deps.pollMs ?? 500, keepAliveMs: deps.keepAliveMs ?? 15_000 };
  const aborts = new Set<AbortController>();
  /** Requests being served, with the token that let them in: a token that stops being valid ends them (cutOff). */
  const open = new Set<OpenRequest>();
  let sweeper: NodeJS.Timeout | undefined;
  let port = 0;

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(error => {
      if (res.headersSent) return res.destroy();
      const status = (error as { status?: number }).status ?? 500;
      sendJson(res, status, { error: status === 500 ? 'Internal error' : (error as Error).message });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', `http://${HOST}`).pathname;
    if (path.startsWith('/_admin/')) return admin(req, res, path);
    const agent = /^\/_agent\/p\/([^/]+)\/([^/]+)\/?$/.exec(path);
    if (agent) {
      let projectId: string;
      let label: string;
      try {
        projectId = decodeURIComponent(agent[1]);
        label = decodeURIComponent(agent[2]);
      } catch {
        return sendJson(res, 400, { error: 'Bad path' });
      }
      return executorRpc(req, res, projectId, label);
    }
    const m = /^\/p\/([^/]+)\/agents\/([^/]+)(\/.*)?$/.exec(path);
    if (!m) return sendJson(res, 404, { error: 'Not found. Agent Cards are at /p/<projectId>/agents/<label>/.well-known/agent-card.json' });
    let projectId: string;
    let label: string;
    try {
      projectId = decodeURIComponent(m[1]);
      label = decodeURIComponent(m[2]);
    } catch {
      return sendJson(res, 400, { error: 'Bad path' });
    }
    const rest = m[3] ?? '';
    if (rest === '/.well-known/agent-card.json') return card(req, res, projectId, label);
    if (rest === '' || rest === '/') return rpc(req, res, projectId, label);
    sendJson(res, 404, { error: 'Not found' });
  }

  function card(req: IncomingMessage, res: ServerResponse, projectId: string, label: string): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Use GET' }, { Allow: 'GET, HEAD' });
    const project = service.projects.get(projectId);
    const found = project && member(project, label);
    if (!project || !found) return sendJson(res, 404, { error: `No agent ${label} in project ${projectId}` });
    let stored: AgentCard;
    try {
      stored = JSON.parse(readFileSync(join(home, 'projects', project.id, cardRelativePath(label)), 'utf8'));
    } catch {
      stored = buildAgentCard(project, found);
    }
    sendJson(res, 200, servedCard(stored, port, project.id, label), { 'Cache-Control': 'no-cache' });
  }

  function unauthorized(res: ServerResponse, token: string | undefined, expired = false): void {
    if (expired) return sendJson(res, 401, { error: 'Token expired' }, { 'WWW-Authenticate': 'Bearer error="invalid_token", error_description="expired"' });
    sendJson(res, 401, { error: token ? 'Invalid or revoked token' : 'Missing bearer token' }, {
      'WWW-Authenticate': token ? 'Bearer realm="a2a", error="invalid_token"' : 'Bearer realm="a2a"',
    });
  }

  async function rpc(req: IncomingMessage, res: ServerResponse, projectId: string, target: string): Promise<void> {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST with a JSON-RPC 2.0 request' }, { Allow: 'POST' });

    const token = bearer(req);
    const project = service.projects.get(projectId);
    const check = token && project ? tokens.lookup(project.id, token) : undefined;
    if (check?.status === 'expired') return unauthorized(res, token, true);
    const sender = check?.status === 'valid' ? check.label : undefined;
    const senderMember = sender && project ? member(project, sender) : undefined;
    if (!project || !sender || !senderMember) return unauthorized(res, token);
    if (!member(project, target)) return sendJson(res, 404, { error: `No agent ${target} in project ${projectId}` });
    const local = typeof senderMember === 'string' || senderMember.kind !== 'remote';

    return serveRpc(req, res, { projectId: project.id, token: token! }, async (request, signal) => {
      const ctx: Ctx = { project, caller: { project, label: sender }, local, target, request, params: request.params ?? {}, res, signal };
      await dispatch(ctx);
    });
  }

  /** The executor API: the token must be the one of the member the URL names. */
  async function executorRpc(req: IncomingMessage, res: ServerResponse, projectId: string, label: string): Promise<void> {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST with a JSON-RPC 2.0 request' }, { Allow: 'POST' });

    const token = bearer(req);
    const project = service.projects.get(projectId);
    if (!project || !token || !member(project, label)) return unauthorized(res, token);
    const check = tokens.lookup(project.id, token);
    if (check.status === 'expired') return unauthorized(res, token, true);
    if (check.status !== 'valid') return unauthorized(res, token);
    if (check.label !== label) return sendJson(res, 403, { error: `This token does not belong to ${label}` });

    return serveRpc(req, res, { projectId: project.id, token }, async (request, signal) => {
      if (!isExecutorMethod(request.method)) throw new RpcError(RPC_CODES.MethodNotFound, `Method not found: ${request.method}`);
      const result = await runExecutor(service, { project, label }, request.method, request.params ?? {}, signal);
      sendJson(res, 200, rpcResult(request.id, result));
    });
  }

  /**
   * A token is checked when a request starts, and again while the request is
   * open (a stream, a held SendMessage, an agent/wait): once it is revoked,
   * rotated out after its grace window or expired, the request ends with 401
   * (or, for a stream that has started, is closed).
   */
  function watch(entry: OpenRequest): void {
    open.add(entry);
    sweeper ??= setInterval(sweep, deps.pollMs ?? 500).unref();
  }

  function unwatch(entry: OpenRequest): void {
    open.delete(entry);
    if (open.size === 0 && sweeper) {
      clearInterval(sweeper);
      sweeper = undefined;
    }
  }

  function sweep(): void {
    // A timer callback that throws takes the whole daemon down; a failed look (a file being replaced) is retried on the next tick.
    try {
      const checks = new Map<string, TokenCheck>();
      for (const entry of [...open]) {
        const key = `${entry.projectId}\n${entry.token}`;
        let check = checks.get(key);
        if (!check) {
          check = service.projects.get(entry.projectId) ? tokens.lookup(entry.projectId, entry.token) : { status: 'unknown' };
          checks.set(key, check);
        }
        if (check.status !== 'valid') cutOff(entry, check.status === 'expired');
      }
    } catch {
      // retried on the next tick
    }
  }

  function cutOff(entry: OpenRequest, expired: boolean): void {
    unwatch(entry);
    if (!entry.res.headersSent) unauthorized(entry.res, entry.token, expired);
    entry.controller.abort();
    if (entry.res.headersSent && !entry.res.writableEnded) entry.res.end();
  }

  /** Checks the content type, reads one JSON-RPC request and runs `run` on it, answering its failures as JSON-RPC errors. */
  async function serveRpc(req: IncomingMessage, res: ServerResponse, auth: { projectId: string; token: string }, run: (request: RpcRequest, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (!/^application\/(json|[\w.+-]+\+json)\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      return sendJson(res, 415, rpcFailure(null, a2aError('ContentTypeNotSupportedError', 'Content-Type must be application/json')));
    }

    if (open.size >= maxOpen) {
      return sendJson(res, 503, rpcFailure(null, new RpcError(RPC_CODES.InternalError, 'Too many open requests; try again shortly')), { 'Retry-After': '5' });
    }

    let id: RpcId = null;
    try {
      let body: unknown;
      try {
        body = JSON.parse((await readBody(req)).toString('utf8'));
      } catch (error) {
        if ((error as { status?: number }).status) throw error;
        throw new RpcError(RPC_CODES.ParseError, 'Invalid JSON payload');
      }
      if (body && typeof body === 'object' && !Array.isArray(body) && (typeof (body as RpcRequest).id === 'string' || typeof (body as RpcRequest).id === 'number')) id = (body as RpcRequest).id;
      const request = parseRequest(body);
      const version = req.headers['a2a-version'];
      if (version !== undefined && String(version).trim() !== A2A_PROTOCOL_VERSION) {
        throw a2aError('VersionNotSupportedError', `A2A-Version ${String(version)} is not supported; this server speaks ${A2A_PROTOCOL_VERSION}`, { supported: A2A_PROTOCOL_VERSION });
      }

      const controller = new AbortController();
      aborts.add(controller);
      const entry: OpenRequest = { ...auth, res, controller };
      watch(entry);
      res.on('close', () => controller.abort());
      try {
        await run(request, controller.signal);
      } finally {
        aborts.delete(controller);
        unwatch(entry);
      }
    } catch (error) {
      if ((error as { status?: number }).status) throw error;
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 200, rpcFailure(id, toRpcError(error)));
    }
  }

  async function dispatch(ctx: Ctx): Promise<void> {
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
  function visibleTask(ctx: Ctx, taskId: string): Task {
    const task = service.store.get(ctx.project.id, taskId);
    if (!task || !service.canSee(ctx.caller, task)) throw a2aError('TaskNotFoundError', `Task ${taskId} not found`, { taskId });
    return task;
  }

  async function sendMessage(ctx: Ctx, streaming: boolean): Promise<unknown> {
    const { params, caller, target, project, signal } = ctx;
    const message = params.message as Params | undefined;
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw invalidParams('message is required');
    if (typeof message.messageId !== 'string' || message.messageId === '') throw invalidParams('message.messageId is required');
    if (message.role !== 'ROLE_USER') throw invalidParams('message.role must be ROLE_USER');
    const parts = readParts(message.parts);
    const config = (params.configuration ?? {}) as Params;
    if (typeof config !== 'object' || Array.isArray(config)) throw invalidParams('configuration must be an object');
    const historyLength = countParam(config, 'historyLength');
    if (config.returnImmediately !== undefined && typeof config.returnImmediately !== 'boolean') throw invalidParams('configuration.returnImmediately must be true or false');
    const returnImmediately = config.returnImmediately === true;
    const contextId = typeof message.contextId === 'string' && message.contextId !== '' ? message.contextId : undefined;

    let task: Task;
    let nudge: NudgeResult = { nudged: false };
    if (typeof message.taskId === 'string' && message.taskId !== '') {
      const known = visibleTask(ctx, message.taskId);
      if (contextId && known.contextId && contextId !== known.contextId) throw invalidParams(`message.contextId ${contextId} does not match the task's context`);
      ({ task, nudge } = await service.replyTo(caller, message.taskId, parts));
    } else {
      const to = member(project, target);
      if (typeof to === 'object' && to.kind === 'remote') {
        if (!to.remote?.cardUrl || !deps.gateway) throw invalidParams(`${target} is a remote member that can't be given tasks`);
        const text = parts.filter(p => typeof p.text === 'string').map(p => p.text).join('\n');
        if (!text) throw invalidParams('Only text parts can be forwarded to a remote member');
        const sent = await deps.gateway.send({ projectId: project.id, from: caller.label, to: target, message: text, ...(contextId ? { contextId } : {}) });
        const mirrored = service.store.get(project.id, sent.taskId);
        if (!mirrored) throw new RpcError(RPC_CODES.InternalError, 'Internal error');
        task = mirrored;
      } else {
        const sent = await service.sendOne(caller, target, parts, contextId);
        if (!sent.task) throw invalidParams(sent.error ?? 'The task could not be created');
        task = sent.task;
        nudge = { nudged: sent.nudged, ...(sent.error ? { error: sent.error } : {}), ...(sent.warning ? { warning: sent.warning } : {}), ...(sent.reason ? { reason: sent.reason } : {}), ...(sent.exited ? { exited: sent.exited } : {}), ...(sent.delivered ? { delivered: sent.delivered, note: sent.note } : {}) };
      }
    }

    if (streaming) {
      openSse(ctx.res);
      await streamTask(streamDeps, ctx.res, ctx.request.id, project.id, task.id, signal, historyLength);
      ctx.res.end();
      return undefined;
    }
    if (!returnImmediately) {
      const settled = await holdUntilSettled(streamDeps, project.id, task.id, holdMs, signal);
      if (settled) task = settled;
    }
    return { task: stripTask(task, historyLength), ...(ctx.local ? { nudge } : {}) };
  }

  function getTask(ctx: Ctx): Task {
    const task = visibleTask(ctx, textParam(ctx.params, 'id'));
    return stripTask(task, countParam(ctx.params, 'historyLength'));
  }

  function listTasks(ctx: Ctx): unknown {
    const { params } = ctx;
    const status = params.status;
    if (status !== undefined && status !== null && status !== '' && status !== 'TASK_STATE_UNSPECIFIED' && (typeof status !== 'string' || !STATES.includes(status))) {
      throw invalidParams(`status must be one of ${STATES.join(', ')}`);
    }
    const args: Params = {};
    for (const key of ['contextId', 'statusTimestampAfter', 'pageToken', 'includeArtifacts']) if (params[key] !== undefined && params[key] !== null && params[key] !== '') args[key] = params[key];
    if (typeof status === 'string' && STATES.includes(status)) args.state = toShortState(status as TaskState);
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

  async function cancelTask(ctx: Ctx): Promise<Task & { nudge?: NudgeResult }> {
    const id = textParam(ctx.params, 'id');
    visibleTask(ctx, id);
    const metadata = ctx.params.metadata;
    const reason = metadata && typeof metadata === 'object' && typeof (metadata as Params).reason === 'string' && (metadata as Params).reason !== '' ? (metadata as Params).reason as string : undefined;
    const { task, nudge } = await service.cancelAs(ctx.caller, id, reason);
    return { ...stripTask(task), ...(ctx.local ? { nudge } : {}) };
  }

  async function subscribe(ctx: Ctx): Promise<void> {
    const id = textParam(ctx.params, 'id');
    const task = visibleTask(ctx, id);
    if (TERMINAL_STATES.includes(task.status.state)) {
      throw a2aError('UnsupportedOperationError', `Task ${id} is already ${toShortState(task.status.state)}; subscribe to a task that is still open`, { taskId: id });
    }
    openSse(ctx.res);
    await streamTask(streamDeps, ctx.res, ctx.request.id, ctx.project.id, id, ctx.signal);
    ctx.res.end();
  }

  async function admin(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const given = bearer(req);
    if (!given || !sameSecret(given, deps.adminToken)) {
      return sendJson(res, 401, { error: 'Invalid admin token' }, { 'WWW-Authenticate': 'Bearer realm="a2a-admin"' });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' }, { Allow: 'POST' });
    let body: Params;
    try {
      const raw = (await readBody(req)).toString('utf8');
      body = raw ? JSON.parse(raw) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    } catch (error) {
      if ((error as { status?: number }).status) throw error;
      return sendJson(res, 400, { error: 'Body must be a JSON object' });
    }
    const need = (...names: string[]) => {
      for (const n of names) if (typeof body[n] !== 'string' || body[n] === '') throw new Error(`${n} is required`);
    };
    try {
      if (path === '/_admin/ping') return sendJson(res, 200, { ok: true, pid: process.pid });
      const gateway = deps.gateway;
      if (!gateway) throw new Error('UnsupportedOperationError: this daemon has no remote gateway');
      switch (path) {
        case '/_admin/remote/send': {
          need('projectId', 'from', 'to', 'message');
          return sendJson(res, 200, await gateway.send(body as never));
        }
        case '/_admin/remote/reply':
          need('projectId', 'from', 'taskId', 'message');
          await gateway.reply(body as never);
          return sendJson(res, 200, { ok: true });
        case '/_admin/remote/cancel':
          need('projectId', 'from', 'taskId');
          await gateway.cancel(body as never);
          return sendJson(res, 200, { ok: true });
        case '/_admin/remote/refresh-card':
          need('projectId', 'label');
          await gateway.refreshCard(body.projectId as string, body.label as string);
          return sendJson(res, 200, { ok: true });
        default:
          return sendJson(res, 404, { error: `Unknown admin endpoint ${path}` });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const named = /^(\w+Error): ([\s\S]*)$/.exec(message);
      const a2a = named && named[1] in A2A_ERROR_CODES ? (named[1] as A2AErrorName) : undefined;
      const invalid = /is required$/.test(message);
      sendJson(res, a2a || invalid ? 400 : 500, { error: a2a ? named![2] : message, ...(a2a ? { a2aError: a2a } : {}) });
    }
  }

  return {
    listen: (wanted: number) => new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(wanted, HOST, () => {
        server.off('error', onError);
        port = (server.address() as AddressInfo).port;
        resolve(port);
      });
    }),
    close: () => new Promise<void>(resolve => {
      if (sweeper) clearInterval(sweeper);
      sweeper = undefined;
      for (const c of aborts) c.abort();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
    busy: () => aborts.size,
    get port() { return port; },
  };
}
