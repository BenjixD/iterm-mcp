import { randomUUID } from 'node:crypto';
import {
  A2A_ERROR_CODES, A2A_PROTOCOL_VERSION, JSONRPC_BINDING,
} from '../protocol/types.js';
import type {
  A2AErrorName, AgentCard, AgentInterface, Message, SecurityRequirement, SecurityScheme, SendMessageRequest, StreamResponse, Task,
} from '../protocol/types.js';
import { RPC_CODES } from './jsonrpc.js';

/**
 * A minimal outbound A2A client for the JSON-RPC binding (spec sections 3, 5,
 * 8 and 9): fetch and check an Agent Card, SendMessage, GetTask, CancelTask
 * and SubscribeToTask (SSE). Uses the global fetch and has no dependencies.
 * Credentials are given by the caller, never kept in or logged by this module.
 */

type ClientErrorName = A2AErrorName | 'ParseError' | 'InvalidRequestError' | 'MethodNotFoundError' | 'InvalidParamsError' | 'InternalError' | 'AuthenticationError' | 'HttpError' | 'NetworkError' | 'AgentCardError' | 'InvalidResponseError';

/** An error from the remote agent or on the way to it. `name` is the A2A error name where there is one. */
export class A2AClientError extends Error {
  readonly code?: number;
  readonly status?: number;
  constructor(name: ClientErrorName, message: string, extra: { code?: number; status?: number } = {}) {
    super(`${name}: ${message}`);
    this.name = name;
    this.code = extra.code;
    this.status = extra.status;
  }
}

/** The standard JSON-RPC codes (jsonrpc.ts) by the name this client gives them; A2A's own are in A2A_ERROR_CODES. */
const STANDARD_ERROR_NAMES: Record<number, ClientErrorName> = {
  [RPC_CODES.ParseError]: 'ParseError',
  [RPC_CODES.InvalidRequest]: 'InvalidRequestError',
  [RPC_CODES.MethodNotFound]: 'MethodNotFoundError',
  [RPC_CODES.InvalidParams]: 'InvalidParamsError',
  [RPC_CODES.InternalError]: 'InternalError',
};

/** The error name for a JSON-RPC error code, if it has one. */
export function errorNameFor(code: number): ClientErrorName | undefined {
  for (const [name, value] of Object.entries(A2A_ERROR_CODES)) if (value === code) return name as A2AErrorName;
  return STANDARD_ERROR_NAMES[code];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The most a remote agent may send in one JSON body, or in one SSE event or line, before we give up on it. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Reads a JSON body, refusing one over `limit` bytes instead of holding it all in memory. */
export async function readJson(res: Response, limit: number = MAX_RESPONSE_BYTES): Promise<unknown> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => undefined);
    throw new A2AClientError('InvalidResponseError', `the response is larger than ${limit} bytes.`);
  }
  if (!res.body) return JSON.parse(await res.text());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new A2AClientError('InvalidResponseError', `the response is larger than ${limit} bytes.`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** The JSONRPC interface of a card, or an error that says what the card offers instead. */
export function jsonRpcInterface(card: AgentCard): AgentInterface {
  const offered = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [];
  const jsonrpc = offered.filter(i => isObject(i) && i.protocolBinding === JSONRPC_BINDING);
  const found = jsonrpc.find(i => typeof i.url === 'string' && /^1(\.|$)/.test(String(i.protocolVersion)));
  if (found) return found;
  if (offered.length === 0) {
    throw new A2AClientError('AgentCardError', 'the card has no supportedInterfaces (it may be an A2A 0.x card; this client needs protocol 1.x).');
  }
  if (jsonrpc.length === 0) {
    const list = offered.map(i => `${i?.protocolBinding} ${i?.protocolVersion}`).join(', ');
    throw new A2AClientError('AgentCardError', `the card offers no ${JSONRPC_BINDING} interface (it offers: ${list}).`);
  }
  throw new A2AClientError('AgentCardError', `the ${JSONRPC_BINDING} interface is protocol ${jsonrpc.map(i => i.protocolVersion).join(', ')}; this client needs 1.x.`);
}

/** Checks the parts of a fetched card the client relies on. */
export function validateCard(raw: unknown): AgentCard {
  if (!isObject(raw)) throw new A2AClientError('AgentCardError', 'the card is not a JSON object.');
  if (typeof raw.name !== 'string' || !raw.name) throw new A2AClientError('AgentCardError', 'the card has no name.');
  const card = raw as unknown as AgentCard;
  if (!isObject(card.capabilities)) card.capabilities = {};
  jsonRpcInterface(card);
  return card;
}

interface FetchOptions {
  fetch?: typeof fetch;
  /** Milliseconds before a non-streaming request is given up. Default 30000. */
  timeoutMs?: number;
}

async function request(fetchFn: typeof fetch, url: string, init: RequestInit, timeoutMs: number | undefined): Promise<Response> {
  try {
    return await fetchFn(url, { ...init, ...(timeoutMs ? { signal: init.signal ?? AbortSignal.timeout(timeoutMs) } : {}) });
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    throw new A2AClientError('NetworkError', `could not reach ${new URL(url).origin}: ${cause?.code ?? cause?.message ?? (e as Error).message}`);
  }
}

/** GETs and checks an Agent Card (spec 8.2). Throws A2AClientError('AgentCardError') if it can't be used. */
export async function fetchAgentCard(cardUrl: string, options: FetchOptions = {}): Promise<AgentCard> {
  let url: URL;
  try {
    url = new URL(cardUrl);
  } catch {
    throw new A2AClientError('AgentCardError', `${JSON.stringify(cardUrl)} is not a URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new A2AClientError('AgentCardError', `the card URL must be http or https, not ${url.protocol}`);
  const res = await request(options.fetch ?? fetch, url.toString(), { headers: { Accept: 'application/json', 'A2A-Version': A2A_PROTOCOL_VERSION } }, options.timeoutMs ?? 30_000);
  if (!res.ok) throw new A2AClientError('AgentCardError', `GET ${url.origin}${url.pathname} answered HTTP ${res.status}.`, { status: res.status });
  let body: unknown;
  try {
    body = await readJson(res);
  } catch (error) {
    if (error instanceof A2AClientError) throw new A2AClientError('AgentCardError', error.message.replace(/^InvalidResponseError: /, ''));
    throw new A2AClientError('AgentCardError', 'the card is not valid JSON.');
  }
  return validateCard(body);
}

interface AuthParts {
  headers: Record<string, string>;
  query: Record<string, string>;
}

/**
 * How to present `credential` to this agent (spec 4.5): the first security
 * requirement we can satisfy, else the first scheme. HTTP Bearer goes in
 * Authorization, an API key where its scheme says. No credential, or no
 * usable scheme: nothing is sent.
 */
export function authFor(card: AgentCard, credential: string | undefined): AuthParts {
  const out: AuthParts = { headers: {}, query: {} };
  if (!credential) return out;
  const schemes = card.securitySchemes ?? {};
  const requirements: SecurityRequirement[] = card.securityRequirements ?? [];
  const names = requirements.flatMap(r => Object.keys(r.schemes ?? {}));
  for (const name of [...names, ...Object.keys(schemes)]) {
    const scheme: SecurityScheme | undefined = schemes[name];
    if (!scheme) continue;
    const http = scheme.httpAuthSecurityScheme;
    if (http && http.scheme.toLowerCase() === 'bearer') {
      out.headers.Authorization = `Bearer ${credential}`;
      return out;
    }
    const key = scheme.apiKeySecurityScheme;
    if (key) {
      if (key.location === 'header') out.headers[key.name] = credential;
      else if (key.location === 'query') out.query[key.name] = credential;
      else out.headers.Cookie = `${key.name}=${credential}`;
      return out;
    }
  }
  return out;
}

interface A2AClientOptions extends FetchOptions {
  card: AgentCard;
  /** Where the card was fetched, to resolve a relative interface URL. */
  cardUrl?: string;
  /** Bearer token or API key, as the card's security schemes say. */
  credential?: string;
}

interface RpcError { code: number; message?: string; data?: unknown }

function rpcError(error: RpcError, status?: number): A2AClientError {
  const code = typeof error.code === 'number' ? error.code : -32603;
  return new A2AClientError(errorNameFor(code) ?? 'InternalError', error.message || `JSON-RPC error ${code}`, { code, status });
}

/** The SendMessage result: spec 3.2.4 wraps it as { task } or { message }; accept the bare object too. */
export type SendMessageResult = { task: Task } | { message: Message };

function toSendResult(result: unknown): SendMessageResult {
  if (isObject(result)) {
    if (isObject(result.task)) return { task: result.task as unknown as Task };
    if (isObject(result.message)) return { message: result.message as unknown as Message };
    if (typeof result.id === 'string' && isObject(result.status)) return { task: result as unknown as Task };
    if (typeof result.messageId === 'string') return { message: result as unknown as Message };
  }
  throw new A2AClientError('InvalidResponseError', 'SendMessage returned neither a task nor a message.');
}

export class A2AClient {
  readonly card: AgentCard;
  private readonly iface: AgentInterface;
  private readonly url: string;
  private readonly credential?: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: A2AClientOptions) {
    this.card = options.card;
    this.iface = jsonRpcInterface(options.card);
    this.url = options.cardUrl ? new URL(this.iface.url, options.cardUrl).toString() : this.iface.url;
    this.credential = options.credential;
    if (this.credential) {
      const target = new URL(this.url);
      if (target.protocol !== 'https:' && !LOOPBACK_HOSTS.has(target.hostname)) {
        throw new A2AClientError('AuthenticationError', `refusing to send a credential over plain ${target.protocol.replace(':', '')} to ${target.host}; the agent's interface URL must be https (or on this machine).`);
      }
    }
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** True if the card says it streams (SubscribeToTask works). */
  get streaming(): boolean {
    return this.card.capabilities?.streaming === true;
  }

  private target(): { url: string; headers: Record<string, string> } {
    const auth = authFor(this.card, this.credential);
    const url = new URL(this.url);
    for (const [k, v] of Object.entries(auth.query)) url.searchParams.set(k, v);
    return {
      url: url.toString(),
      headers: { 'Content-Type': 'application/json', 'A2A-Version': this.iface.protocolVersion || A2A_PROTOCOL_VERSION, ...auth.headers },
    };
  }

  private body(method: string, params: Record<string, unknown>): string {
    return JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params: { ...(this.iface.tenant ? { tenant: this.iface.tenant } : {}), ...params } });
  }

  private async httpError(res: Response): Promise<A2AClientError> {
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      return new A2AClientError('HttpError', `the agent redirected us (HTTP ${res.status}); redirects are not followed when a credential is sent.`, { status: res.status });
    }
    let parsed: unknown;
    try {
      parsed = await readJson(res);
    } catch {
      // not JSON, or too large: fall through to the HTTP status
    }
    if (isObject(parsed) && isObject(parsed.error)) return rpcError(parsed.error as unknown as RpcError, res.status);
    if (res.status === 401 || res.status === 403) {
      return new A2AClientError('AuthenticationError', `the agent refused our credential (HTTP ${res.status}).`, { status: res.status });
    }
    return new A2AClientError('HttpError', `the agent answered HTTP ${res.status}.`, { status: res.status });
  }

  private async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const { url, headers } = this.target();
    const res = await request(this.fetchFn, url, { method: 'POST', redirect: 'manual', headers: { ...headers, Accept: 'application/json' }, body: this.body(method, params) }, this.timeoutMs);
    if (!res.ok) throw await this.httpError(res);
    let payload: unknown;
    try {
      payload = await readJson(res);
    } catch (error) {
      if (error instanceof A2AClientError) throw error;
      throw new A2AClientError('InvalidResponseError', `${method} did not return JSON.`);
    }
    if (!isObject(payload)) throw new A2AClientError('InvalidResponseError', `${method} returned a ${typeof payload}.`);
    if (isObject(payload.error)) throw rpcError(payload.error as unknown as RpcError);
    if (payload.result === undefined) throw new A2AClientError('InvalidResponseError', `${method} returned no result.`);
    return payload.result;
  }

  async sendMessage(request: SendMessageRequest): Promise<SendMessageResult> {
    return toSendResult(await this.call('SendMessage', request as unknown as Record<string, unknown>));
  }

  async getTask(id: string, historyLength?: number): Promise<Task> {
    return this.task('GetTask', await this.call('GetTask', { id, ...(historyLength !== undefined ? { historyLength } : {}) }));
  }

  async cancelTask(id: string): Promise<Task> {
    return this.task('CancelTask', await this.call('CancelTask', { id }));
  }

  private task(method: string, result: unknown): Task {
    if (isObject(result) && isObject(result.task)) return result.task as unknown as Task;
    if (isObject(result) && typeof result.id === 'string' && isObject(result.status)) return result as unknown as Task;
    throw new A2AClientError('InvalidResponseError', `${method} did not return a task.`);
  }

  /**
   * SubscribeToTask (spec 3.1.6): yields each StreamResponse from the SSE
   * stream until the agent closes it or `signal` aborts. The first event is
   * the task as it is now.
   */
  async *subscribeToTask(id: string, signal?: AbortSignal): AsyncGenerator<StreamResponse> {
    const { url, headers } = this.target();
    const res = await request(this.fetchFn, url, { method: 'POST', redirect: 'manual', headers: { ...headers, Accept: 'text/event-stream' }, body: this.body('SubscribeToTask', { id }), signal }, undefined);
    if (!res.ok) throw await this.httpError(res);
    const type = res.headers.get('content-type') ?? '';
    if (!type.includes('text/event-stream')) {
      // An agent may answer a failed subscription with a plain JSON-RPC error.
      let payload: unknown;
      try {
        payload = await readJson(res);
      } catch {
        throw new A2AClientError('InvalidResponseError', `SubscribeToTask answered ${type || 'without a content type'}, not an event stream.`);
      }
      if (isObject(payload) && isObject(payload.error)) throw rpcError(payload.error as unknown as RpcError);
      throw new A2AClientError('InvalidResponseError', `SubscribeToTask answered ${type || 'without a content type'}, not an event stream.`);
    }
    if (!res.body) return;
    for await (const data of sseData(res.body)) {
      let event: unknown;
      try {
        event = JSON.parse(data);
      } catch {
        throw new A2AClientError('InvalidResponseError', 'an event in the stream is not JSON.');
      }
      if (!isObject(event)) continue;
      if (isObject(event.error)) throw rpcError(event.error as unknown as RpcError);
      const payload = 'jsonrpc' in event || 'result' in event ? event.result : event;
      if (isObject(payload)) yield payload as StreamResponse;
    }
  }
}

/** The `data` of each Server-Sent Event in a byte stream (WHATWG SSE: events end at a blank line, data lines are joined with \n). */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let dataSize = 0;
  const line = (text: string): string | undefined => {
    if (text === '') {
      if (data.length === 0) return undefined;
      const joined = data.join('\n');
      data = [];
      dataSize = 0;
      return joined;
    }
    if (text.startsWith(':')) return undefined;
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      dataSize += value.length;
      if (dataSize > MAX_RESPONSE_BYTES) throw new A2AClientError('InvalidResponseError', 'an event in the stream is too large.');
      data.push(value);
    }
    return undefined;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_RESPONSE_BYTES) throw new A2AClientError('InvalidResponseError', 'a line in the event stream is too long.');
      let m: RegExpExecArray | null;
      while ((m = /\r\n|\n|\r/.exec(buffer))) {
        if (m[0] === '\r' && m.index + 1 === buffer.length) break; // might be the start of \r\n
        const text = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        const event = line(text);
        if (event !== undefined) yield event;
      }
    }
    buffer += decoder.decode();
    if (buffer) line(buffer);
    const last = line('');
    if (last !== undefined) yield last;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // already closed
    }
  }
}
