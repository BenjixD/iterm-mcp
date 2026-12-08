import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AddressInfo } from 'node:net';
import { buildAgentCard, cardRelativePath } from '../projects/agentCard.js';
import { findMemberByLabel } from '../projects/members.js';
import type TaskService from '../tasks/TaskService.js';
import { TokenStore } from '../auth/TokenStore.js';
import { A2A_PROTOCOL_VERSION, AgentCard, JSONRPC_BINDING } from './types.js';
import { memberHttpUrl } from './contracts.js';
import type { RemoteGateway } from './contracts.js';
import { isExecutorMethod, runExecutor } from './executor.js';
import { bearerToken, readBody, sameSecret, sendJson, sendUnauthorized } from './http.js';
import { RPC_CODES, RpcError, RpcId, RpcRequest, a2aError, parseRequest, rpcFailure, rpcResult, toRpcError } from './jsonrpc.js';
import { MethodContext, createMethods } from './methods.js';
import { OpenRequest, OpenRequests } from './OpenRequests.js';
import { StreamDeps } from './sse.js';

/**
 * The HTTP server of the A2A daemon, on node:http: routing, bearer-token
 * authentication and the JSON-RPC envelope. One server serves every member of
 * every project:
 *
 *   GET  /p/<projectId>/agents/<label>/.well-known/agent-card.json   public
 *   POST /p/<projectId>/agents/<label>/                              A2A JSON-RPC, bearer token of any member
 *   POST /_agent/p/<projectId>/<label>/                              executor API, bearer token of <label>
 *   POST /_admin/ping                                                daemon admin token
 *
 * The token decides the sender (auth/TokenStore.ts); on the A2A endpoint the URL's
 * label is the recipient. The methods themselves are in methods.ts and
 * executor.ts; the rules of TaskService decide who may do what, so every
 * caller, a remote agent or a pane, is held to the same rules.
 */

interface A2AServerDeps {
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

const DEFAULT_HOLD_MS = 10 * 60 * 1000;
const DEFAULT_MAX_OPEN = 256;
const DEFAULT_POLL_MS = 500;
const DEFAULT_KEEP_ALIVE_MS = 15_000;
const HOST = '127.0.0.1';
const JSON_CONTENT_TYPE = /^application\/(json|[\w.+-]+\+json)\s*(;|$)/i;

/**
 * The Agent Card the daemon serves for a member: the stored card with the
 * JSON-RPC interface as its only interface, at the daemon's current address
 * (the stored card has a placeholder URL), streaming on, and the bearer
 * scheme every request needs.
 */
export function servedCard(stored: AgentCard, port: number, projectId: string, label: string): AgentCard {
  return {
    ...stored,
    supportedInterfaces: [
      { url: memberHttpUrl(port, projectId, label), protocolBinding: JSONRPC_BINDING, protocolVersion: A2A_PROTOCOL_VERSION },
    ],
    capabilities: { ...stored.capabilities, streaming: true, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  };
}

/** The two path segments of `match` (projectId, label), decoded; undefined if they are not valid URI encoding. */
function decodedSegments(match: RegExpExecArray): { projectId: string; label: string } | undefined {
  try {
    return { projectId: decodeURIComponent(match[1]), label: decodeURIComponent(match[2]) };
  } catch {
    return undefined;
  }
}

/** The JSON body of a request. A malformed body is a ParseError; a too large one keeps its HTTP status. */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse((await readBody(req)).toString('utf8'));
  } catch (error) {
    if ((error as { status?: number }).status) throw error;
    throw new RpcError(RPC_CODES.ParseError, 'Invalid JSON payload');
  }
}

/** The id of a request body that has one, so that even an invalid request is answered with it. */
function requestIdOf(body: unknown): RpcId {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const id = (body as RpcRequest).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

export function createA2AServer(deps: A2AServerDeps): A2AServer {
  const { service, home } = deps;
  const tokens = deps.tokens ?? new TokenStore(home);
  const maxOpen = deps.maxOpen ?? DEFAULT_MAX_OPEN;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const streamDeps: StreamDeps = { store: service.store, events: service.events, home, pollMs, keepAliveMs: deps.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS };
  const dispatch = createMethods({ service, gateway: deps.gateway, streamDeps, holdMs: deps.holdMs ?? DEFAULT_HOLD_MS });
  const openRequests = new OpenRequests(
    (projectId, token) => (service.projects.get(projectId) ? tokens.lookup(projectId, token) : { status: 'unknown' }),
    pollMs,
  );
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

    const executorPath = /^\/_agent\/p\/([^/]+)\/([^/]+)\/?$/.exec(path);
    if (executorPath) {
      const segments = decodedSegments(executorPath);
      return segments ? executorRpc(req, res, segments.projectId, segments.label) : sendJson(res, 400, { error: 'Bad path' });
    }

    const memberPath = /^\/p\/([^/]+)\/agents\/([^/]+)(\/.*)?$/.exec(path);
    if (!memberPath) return sendJson(res, 404, { error: 'Not found. Agent Cards are at /p/<projectId>/agents/<label>/.well-known/agent-card.json' });
    const segments = decodedSegments(memberPath);
    if (!segments) return sendJson(res, 400, { error: 'Bad path' });
    const rest = memberPath[3] ?? '';
    if (rest === '/.well-known/agent-card.json') return card(req, res, segments.projectId, segments.label);
    if (rest === '' || rest === '/') return rpc(req, res, segments.projectId, segments.label);
    sendJson(res, 404, { error: 'Not found' });
  }

  function card(req: IncomingMessage, res: ServerResponse, projectId: string, label: string): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Use GET' }, { Allow: 'GET, HEAD' });
    const project = service.projects.get(projectId);
    const member = project && findMemberByLabel(project, label);
    if (!project || !member) return sendJson(res, 404, { error: `No agent ${label} in project ${projectId}` });
    let stored: AgentCard;
    try {
      stored = JSON.parse(readFileSync(join(home, 'projects', project.id, cardRelativePath(label)), 'utf8'));
    } catch {
      stored = buildAgentCard(project, member);
    }
    sendJson(res, 200, servedCard(stored, port, project.id, label), { 'Cache-Control': 'no-cache' });
  }

  /** The A2A endpoint of member `target`: the token of any member of the project says who the sender is. */
  async function rpc(req: IncomingMessage, res: ServerResponse, projectId: string, target: string): Promise<void> {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST with a JSON-RPC 2.0 request' }, { Allow: 'POST' });

    const token = bearerToken(req);
    const project = service.projects.get(projectId);
    const check = token && project ? tokens.lookup(project.id, token) : undefined;
    if (check?.status === 'expired') return sendUnauthorized(res, token, true);
    const sender = check?.status === 'valid' ? check.label : undefined;
    const senderMember = sender && project ? findMemberByLabel(project, sender) : undefined;
    if (!project || !sender || !senderMember) return sendUnauthorized(res, token);
    if (!findMemberByLabel(project, target)) return sendJson(res, 404, { error: `No agent ${target} in project ${projectId}` });
    const local = senderMember.kind !== 'remote';

    return serveRpc(req, res, { projectId: project.id, token: token! }, async (request, signal) => {
      const context: MethodContext = { project, caller: { project, label: sender }, local, target, request, params: request.params ?? {}, res, signal };
      await dispatch(context);
    });
  }

  /** The executor API: the token must be the one of the member the URL names. */
  async function executorRpc(req: IncomingMessage, res: ServerResponse, projectId: string, label: string): Promise<void> {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST with a JSON-RPC 2.0 request' }, { Allow: 'POST' });

    const token = bearerToken(req);
    const project = service.projects.get(projectId);
    if (!project || !token || !findMemberByLabel(project, label)) return sendUnauthorized(res, token);
    const check = tokens.lookup(project.id, token);
    if (check.status === 'expired') return sendUnauthorized(res, token, true);
    if (check.status !== 'valid') return sendUnauthorized(res, token);
    if (check.label !== label) return sendJson(res, 403, { error: `This token does not belong to ${label}` });

    return serveRpc(req, res, { projectId: project.id, token }, async (request, signal) => {
      if (!isExecutorMethod(request.method)) throw new RpcError(RPC_CODES.MethodNotFound, `Method not found: ${request.method}`);
      const result = await runExecutor(service, { project, label }, request.method, request.params ?? {}, signal);
      sendJson(res, 200, rpcResult(request.id, result));
    });
  }

  /** Checks the content type, reads one JSON-RPC request and runs `run` on it, answering its failures as JSON-RPC errors. */
  async function serveRpc(req: IncomingMessage, res: ServerResponse, auth: { projectId: string; token: string }, run: (request: RpcRequest, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (!JSON_CONTENT_TYPE.test(req.headers['content-type'] ?? '')) {
      return sendJson(res, 415, rpcFailure(null, a2aError('ContentTypeNotSupportedError', 'Content-Type must be application/json')));
    }
    if (openRequests.size >= maxOpen) {
      return sendJson(res, 503, rpcFailure(null, new RpcError(RPC_CODES.InternalError, 'Too many open requests; try again shortly')), { 'Retry-After': '5' });
    }

    let id: RpcId = null;
    try {
      const body = await readJsonBody(req);
      id = requestIdOf(body);
      const request = parseRequest(body);
      const version = req.headers['a2a-version'];
      if (version !== undefined && String(version).trim() !== A2A_PROTOCOL_VERSION) {
        throw a2aError('VersionNotSupportedError', `A2A-Version ${String(version)} is not supported; this server speaks ${A2A_PROTOCOL_VERSION}`, { supported: A2A_PROTOCOL_VERSION });
      }

      const open: OpenRequest = { ...auth, res, controller: new AbortController() };
      openRequests.add(open);
      res.on('close', () => open.controller.abort());
      try {
        await run(request, open.controller.signal);
      } finally {
        openRequests.remove(open);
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

  /** The only admin endpoint is /_admin/ping, which daemonClient uses to check that the daemon in daemon.json is alive. */
  function admin(req: IncomingMessage, res: ServerResponse, path: string): void {
    const given = bearerToken(req);
    if (!given || !sameSecret(given, deps.adminToken)) {
      return sendJson(res, 401, { error: 'Invalid admin token' }, { 'WWW-Authenticate': 'Bearer realm="a2a-admin"' });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' }, { Allow: 'POST' });
    if (path !== '/_admin/ping') return sendJson(res, 404, { error: `Unknown admin endpoint ${path}` });
    sendJson(res, 200, { ok: true, pid: process.pid });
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
      openRequests.abortAll();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
    busy: () => openRequests.size,
    get port() { return port; },
  };
}
