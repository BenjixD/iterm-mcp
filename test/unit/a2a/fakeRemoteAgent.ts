import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

/**
 * A fake remote A2A agent on a loopback node:http server: Agent Card,
 * JSON-RPC (SendMessage, GetTask, CancelTask) and SubscribeToTask over SSE.
 * Tests drive the task with `update()`, which also feeds open streams.
 */
/** The JSON this fake sends and receives is whatever the test makes it; no schema is enforced. */
type Json = Record<string, any>;

export interface FakeRemoteOptions {
  streaming?: boolean;
  token?: string;
  interfaces?: Json[];
  wrapSendResult?: boolean;
  card?: Json;
}

export async function startFakeRemote(options: FakeRemoteOptions = {}) {
  const opts = { streaming: false, token: undefined, interfaces: undefined, wrapSendResult: true, ...options };
  const tasks = new Map<string, Json>();
  const streams = new Set<{ taskId: string; res: ServerResponse }>();
  const requests: Json[] = [];
  const agent = {
    tasks,
    requests,
    failing: false,
    /** Fail this many more calls, then work again. */
    failNext: 0,
    brokenStreams: false,
    rpc: (method: string) => requests.filter(r => r.body?.method === method),
    url: '',
    cardUrl: '',
    card: {} as Json,
    messageOnly: false,
    close: async () => {
      for (const s of streams) s.res.end();
      streams.clear();
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
    },
    closeStreams: () => { for (const s of streams) s.res.end(); streams.clear(); },
    /** Changes a task and tells the streams: { state?, message?: string, artifacts?: [{artifactId,name,parts,...}], chunks?: boolean } */
    update(taskId: string, change: { state?: string; message?: string; artifacts?: Json[]; inHistory?: boolean }) {
      const task = tasks.get(taskId)!;
      const stamp = new Date().toISOString();
      const send = (event: Json) => {
        for (const s of [...streams]) if (s.taskId === taskId) { s.res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: event })}\n\n`); }
      };
      let message: Json | undefined;
      if (change.message !== undefined) {
        message = { messageId: randomUUID(), taskId, contextId: task.contextId, role: 'ROLE_AGENT', parts: [{ text: change.message }] };
        if (change.inHistory !== false) task.history.push(message);
      }
      for (const a of change.artifacts ?? []) {
        task.artifacts = [...(task.artifacts ?? []), a];
        send({ artifactUpdate: { taskId, contextId: task.contextId, artifact: a, lastChunk: true } });
      }
      if (change.state) {
        task.status = { state: change.state, ...(message ? { message } : {}), timestamp: stamp };
        send({ statusUpdate: { taskId, contextId: task.contextId, status: task.status } });
        const terminal = ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED', 'TASK_STATE_INPUT_REQUIRED'].includes(change.state);
        if (terminal) for (const s of [...streams]) if (s.taskId === taskId) { s.res.end(); streams.delete(s); }
      }
    },
  };

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const rpcError = (res: ServerResponse, id: unknown, code: number, message: string) => json(res, 200, { jsonrpc: '2.0', id, error: { code, message } });

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      if (req.method === 'GET' && url.pathname === '/.well-known/agent-card.json') {
        requests.push({ kind: 'card', headers: req.headers });
        return json(res, 200, agent.card);
      }
      if (req.method !== 'POST' || url.pathname !== '/rpc') return json(res, 404, { error: 'not found' });
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ kind: 'rpc', headers: req.headers, body, query: Object.fromEntries(url.searchParams) });
      if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
        return json(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      }
      if (agent.failNext > 0) { agent.failNext--; return json(res, 500, { error: 'boom' }); }
      if (agent.failing) return json(res, 500, { error: 'boom' });
      const { id, method, params } = body!;
      if (method === 'SendMessage') {
        const message = params.message;
        let task: Json | undefined;
        if (message.taskId) {
          task = tasks.get(message.taskId);
          if (!task) return rpcError(res, id, -32001, 'Task not found');
          task.history.push(message);
          task.status = { state: 'TASK_STATE_WORKING', timestamp: new Date().toISOString() };
        } else {
          if (agent.messageOnly) {
            return json(res, 200, { jsonrpc: '2.0', id, result: { message: { messageId: randomUUID(), role: 'ROLE_AGENT', parts: [{ text: 'Paris.' }] } } });
          }
          task = {
            id: `rt-${tasks.size + 1}`,
            contextId: `rc-${tasks.size + 1}`,
            status: { state: 'TASK_STATE_WORKING', timestamp: new Date().toISOString() },
            history: [message],
          };
          tasks.set(task.id, task);
        }
        return json(res, 200, { jsonrpc: '2.0', id, result: opts.wrapSendResult ? { task: structuredClone(task) } : structuredClone(task) });
      }
      if (method === 'GetTask') {
        const task = tasks.get(params.id);
        if (!task) return rpcError(res, id, -32001, 'Task not found');
        return json(res, 200, { jsonrpc: '2.0', id, result: structuredClone(task) });
      }
      if (method === 'CancelTask') {
        const task = tasks.get(params.id);
        if (!task) return rpcError(res, id, -32001, 'Task not found');
        if (['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED'].includes(task.status.state)) return rpcError(res, id, -32002, 'Task cannot be canceled');
        task.status = { state: 'TASK_STATE_CANCELED', timestamp: new Date().toISOString() };
        return json(res, 200, { jsonrpc: '2.0', id, result: structuredClone(task) });
      }
      if (method === 'SubscribeToTask') {
        const task = tasks.get(params.id);
        if (!task) return rpcError(res, id, -32001, 'Task not found');
        if (agent.brokenStreams) return rpcError(res, id, -32004, 'streaming is not supported');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { task: structuredClone(task) } })}\n\n`);
        const stream = { taskId: task.id, res };
        streams.add(stream);
        res.on('close', () => streams.delete(stream));
        return;
      }
      return rpcError(res, id, -32601, 'Method not found');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  agent.url = `http://127.0.0.1:${port}`;
  agent.cardUrl = `${agent.url}/.well-known/agent-card.json`;
  agent.card = {
    name: 'Remote Researcher',
    description: 'Looks things up',
    supportedInterfaces: opts.interfaces ?? [{ url: `${agent.url}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    version: '1.0.0',
    capabilities: { streaming: opts.streaming, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 'research', name: 'Research', description: 'Finds facts', tags: ['research'] }],
    ...(opts.token ? {
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
      securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    } : {}),
    ...(opts.card ?? {}),
  };
  return agent;
}

export const until = async <T>(check: () => T | Promise<T>, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for a condition');
    await new Promise(r => setTimeout(r, 10));
  }
};
