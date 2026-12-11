import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import TaskTools, { MAX_WAIT_SECONDS, TASK_TOOL_NAMES, UPDATE_STATES, isTaskTool } from '../../../src/mcp/TaskTools.js';
import { memberToken } from '../../../src/auth/memberTokens.js';
import { TokenStore } from '../../../src/auth/TokenStore.js';
import type { ProcessEntry } from '../../../src/terminal/index.js';
import type { TaskToolName } from '../../../src/mcp/TaskTools.js';
import { memberExecutorUrl, memberHttpUrl } from '../../../src/protocol/contracts.js';

/**
 * The task_* tools are thin clients: these tests run them against a fake
 * daemon (a loopback JSON-RPC server that records what it is sent and answers
 * with what a test says), and check the requests they make and the results
 * they return. The rules themselves are the daemon's (TaskService).
 */

const ORCH = 'ORCH-PANE';
const API = 'API-PANE';
const WEB = 'WEB-PANE';
const SHELL = 'SHELL-PANE';

/** What the fake daemon saw, and what it answers; JSON shapes are what each test checks. */
type Json = Record<string, any>;
interface Seen { path: string; auth?: string; version?: string | string[]; id: unknown; method: string; params: Json }
type Answer = { result?: unknown; error?: { code: number; message: string }; status?: number; body?: unknown };
/** A tool result: JSON of whatever shape the tool returns. */
type Result = any;

let home: string;
let projects: ProjectStore;
let tools: TaskTools;
let pane: string | undefined;
let server: Server;
let port: number;
let requests: Seen[];
let answer: (entry: Seen) => Answer | Promise<Answer>;
let ensureCalls: number;
let tokens: TokenStore;
let agentSession: string | undefined;
let ancestors: Array<{ args: string }>;

const as = (p: string | undefined) => { pane = p; };
const call = (name: string, args: Record<string, unknown> = {}) => tools.call(name as TaskToolName, args) as Promise<Result>;
const errorOf = async (promise: Promise<unknown>) => { try { await promise; } catch (e) { return (e as Error).message; } throw new Error('expected an error'); };
const rpcResult = (result: unknown) => ({ result });
const rpcError = (code: number, message: string) => ({ error: { code, message } });
const taskOf = (id: string, state = 'TASK_STATE_SUBMITTED') => ({ id, contextId: 'c', status: { state, timestamp: '2026-12-05T10:00:00Z' } });
const lastRequest = () => requests[requests.length - 1];

function startFake() {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      const rpc = body ? JSON.parse(body) : {};
      const entry: Seen = { path: req.url!, auth: req.headers.authorization, version: req.headers['a2a-version'], id: rpc.id, method: rpc.method, params: rpc.params };
      requests.push(entry);
      const out = await answer(entry);
      if (out.status) {
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(out.body ?? {}));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...out }));
    });
  });
  return new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => { port = (server.address() as AddressInfo).port; resolve(); }));
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-tt-'));
  projects = new ProjectStore(home);
  tokens = new TokenStore(home);
  projects.create({ name: 'Team', orchestratorSessionId: ORCH });
  projects.addMember('team', { sessionId: API, label: 'api', kind: 'agent' });
  projects.addMember('team', { sessionId: WEB, label: 'web', kind: 'agent' });
  projects.addMember('team', { sessionId: SHELL, label: 'logs', kind: 'shell' });
  requests = [];
  agentSession = undefined;
  ancestors = [];
  ensureCalls = 0;
  answer = () => rpcResult({});
  await startFake();
  as(ORCH);
  tools = new TaskTools({
    projects,
    self: () => pane,
    agentSession: () => agentSession,
    ancestors: () => ancestors as ProcessEntry[],
    ensure: async () => { ensureCalls++; return { pid: process.pid, port, startedAt: '', adminToken: 'x' }; },
  });
});
afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  rmSync(home, { recursive: true, force: true });
});

describe('the tools', () => {
  test('are always listed, and all are task tools', () => {
    expect(TASK_TOOL_NAMES).toEqual(['task_send', 'task_get', 'task_list', 'task_update', 'task_reply', 'task_cancel', 'task_wait']);
    expect(TASK_TOOL_NAMES.every(isTaskTool)).toBe(true);
    expect(isTaskTool('send_to_sessions')).toBe(false);
    expect(UPDATE_STATES).toContain('completed');
    expect(MAX_WAIT_SECONDS).toBe(60);
  });
});

describe('caller identity: pane, member label, token', () => {
  test('a member pane calls as its label with its own token, and a label in the arguments is ignored', async () => {
    as(API);
    await call('task_get', { taskId: 'T-1', from: 'orchestrator', label: 'web' });
    expect(lastRequest().path).toBe(new URL(memberExecutorUrl(port, 'team', 'api')).pathname);
    const token = memberToken('team', 'api', home)!;
    expect(lastRequest().auth).toBe(`Bearer ${token}`);
    expect(tokens.resolve('team', token)).toBe('api');

    as(WEB);
    await call('task_get', { taskId: 'T-1' });
    expect(lastRequest().path).toBe(new URL(memberExecutorUrl(port, 'team', 'web')).pathname);
    expect(tokens.resolve('team', lastRequest().auth!.slice('Bearer '.length))).toBe('web');
  });

  test('the orchestrator pane calls as "orchestrator"', async () => {
    await call('task_list');
    expect(lastRequest().path).toBe(new URL(memberExecutorUrl(port, 'team', 'orchestrator')).pathname);
    expect(tokens.resolve('team', lastRequest().auth!.slice('Bearer '.length))).toBe('orchestrator');
  });

  test('a project that has no member tokens yet gets them on first use, and keeps them after', async () => {
    expect(memberToken('team', 'api', home)).toBeUndefined();
    as(API);
    await call('task_list');
    const first = memberToken('team', 'api', home);
    expect(first).toBeDefined();
    await call('task_list');
    expect(memberToken('team', 'api', home)).toBe(first);
    expect(requests.map((r: Json) => r.auth)).toEqual([`Bearer ${first}`, `Bearer ${first}`]);
  });

  test('a pane that is in no project cannot use the tools, and nothing is sent', async () => {
    as('STRANGER');
    expect(await errorOf(call('task_wait', { timeoutSeconds: 0 }))).toMatch(/not a member of any project/);
    as(undefined);
    expect(await errorOf(call('task_get', { taskId: 'T-1' }))).toMatch(/Can't tell which pane/);
    expect(requests).toEqual([]);
    expect(ensureCalls).toBe(0);
  });

  test('without a pane, the caller is found by its opencode session id', async () => {
    projects.addMember('team', { sessionId: 'OC-PANE', label: 'oc', kind: 'agent', agentSessionId: 'ses_oc1' });
    as(undefined);
    agentSession = 'ses_oc1';
    expect(tools.caller()).toMatchObject({ label: 'oc', project: { id: 'team' } });
    agentSession = 'ses_unknown';
    expect(await errorOf(call('task_get', { taskId: 'T-1' }))).toMatch(/Your session is not a member of any project/);
    expect(requests).toEqual([]);
  });

  test('without a pane or env, a Claude worker is found by the --session-id of the claude process above the server', async () => {
    const claudeId = '5b3f0c1e-9a47-4f0e-8d5e-2f6d1c0a7b11';
    projects.addMember('team', { sessionId: 'CL-PANE', label: 'cl', kind: 'agent', claudeSessionId: claudeId });
    as(undefined);
    ancestors = [{ args: 'node build/index.js' }, { args: `claude --model opus --session-id ${claudeId} --add-dir /x --` }, { args: '-zsh' }];
    expect(tools.caller()).toMatchObject({ label: 'cl', project: { id: 'team' } });
    answer = () => rpcResult({ id: 'T-1' });
    await call('task_get', { taskId: 'T-1' });
    expect(tokens.resolve('team', lastRequest().auth!.slice('Bearer '.length))).toBe('cl');
    ancestors = [{ args: `claude --resume ${claudeId}` }];
    expect(tools.caller().label).toBe('cl');
  });

  test('a known pane is used as it is: its session ids are not consulted', async () => {
    as('STRANGER');
    agentSession = 'ses_x';
    expect(await errorOf(call('task_get', { taskId: 'T-1' }))).toMatch(/Your pane \(STRANGER\) is not a member/);
  });

  test('an orchestrator pane that is also a registered session counts once, as the orchestrator', async () => {
    projects.addMember('team', { sessionId: ORCH, label: 'lead', kind: 'agent' });
    answer = () => rpcResult({ task: taskOf('T-1') });
    const [r] = await call('task_send', { to: 'api', message: 'x' });
    expect(r.taskId).toBe('T-1');
    expect(tokens.resolve('team', lastRequest().auth!.slice('Bearer '.length))).toBe('orchestrator');
    expect(tools.caller()).toMatchObject({ label: 'orchestrator', project: { id: 'team' } });
    expect(tools.caller('team').label).toBe('orchestrator');
  });

  test('projectId is inferred, and needed when the caller is in several projects', async () => {
    projects.create({ name: 'Other', orchestratorSessionId: ORCH });
    answer = () => rpcResult({ task: taskOf('T-1') });
    expect(await errorOf(call('task_send', { to: 'api', message: 'x' }))).toMatch(/several projects \(team, other\); pass projectId/);
    const [r] = await call('task_send', { to: 'api', message: 'x', projectId: 'team' });
    expect(r.taskId).toBe('T-1');
    expect(lastRequest().path).toBe(new URL(memberHttpUrl(port, 'team', 'api')).pathname);
    await call('task_send', { to: 'api', message: 'x', projectId: 'other' });
    expect(lastRequest().path).toBe(new URL(memberHttpUrl(port, 'other', 'api')).pathname);
    as(API);
    expect(await errorOf(call('task_get', { taskId: 'T-1', projectId: 'other' }))).toMatch(/not a member of project other/);
  });
});

describe('the daemon', () => {
  test('is ensured on every call, before the request', async () => {
    answer = () => rpcResult({ tasks: [] });
    await call('task_list');
    expect(ensureCalls).toBe(1);
    await call('task_list');
    await call('task_wait', { timeoutSeconds: 0 });
    expect(ensureCalls).toBe(3);
    expect(requests).toHaveLength(3);
  });

  test('is started when it is down: the request goes to the daemon ensureDaemon returns', async () => {
    const dead = server;
    let up = false;
    tools = new TaskTools({
      projects,
      self: () => pane,
      ensure: async () => { up = true; return { pid: process.pid, port, startedAt: '', adminToken: 'x' }; },
    });
    answer = () => rpcResult({ tasks: [] });
    expect(up).toBe(false);
    await call('task_list');
    expect(up).toBe(true);
    expect(dead).toBe(server);
    expect(requests).toHaveLength(1);
  });

  test('that cannot be started is an error, and no request is made', async () => {
    tools = new TaskTools({ projects, self: () => pane, ensure: async () => { throw new Error('The A2A daemon did not start within 10 s'); } });
    expect(await errorOf(call('task_list'))).toMatch(/did not start/);
    const [r] = await call('task_send', { to: 'api', message: 'x' }).catch(e => [{ error: e.message }]);
    expect(r.error).toMatch(/did not start/);
    expect(requests).toEqual([]);
  });

  test('that does not answer is reported as unreachable', async () => {
    const closed = port;
    await new Promise(resolve => server.close(resolve));
    tools = new TaskTools({ projects, self: () => pane, ensure: async () => ({ pid: process.pid, port: closed, startedAt: '', adminToken: 'x' }) });
    expect(await errorOf(call('task_list'))).toMatch(/Could not reach the A2A daemon/);
    await startFake();
  });
});

describe('task_send', () => {
  test('SendMessage to the recipient\'s member URL with returnImmediately; the result keeps its shape', async () => {
    answer = () => rpcResult({ task: taskOf('T-1'), nudge: { nudged: true } });
    const result = await call('task_send', { to: 'api', message: 'Add retry\nwith backoff' });
    expect(result).toEqual([{ taskId: 'T-1', to: 'api', nudged: true }]);
    expect(requests).toHaveLength(1);
    const r = lastRequest();
    expect(r.path).toBe(new URL(memberHttpUrl(port, 'team', 'api')).pathname);
    expect(r.method).toBe('SendMessage');
    expect(r.version).toBe('1.0');
    expect(r.auth).toBe(`Bearer ${memberToken('team', 'orchestrator', home)}`);
    expect(r.params.message).toMatchObject({ role: 'ROLE_USER', parts: [{ text: 'Add retry\nwith backoff' }] });
    expect(r.params.message.messageId).toEqual(expect.any(String));
    expect(r.params.message).not.toHaveProperty('taskId');
    expect(r.params.message).not.toHaveProperty('contextId');
    expect(r.params.configuration).toEqual({ returnImmediately: true });
  });

  test('passes contextId when given, and carries the nudge error and warning into the result', async () => {
    answer = (r) => r.path.includes('/api/')
      ? rpcResult({ task: taskOf('T-1'), nudge: { nudged: false, error: 'Could not nudge api: gone' } })
      : rpcResult({ task: taskOf('T-2'), nudge: { nudged: true, warning: 'may be sitting unsent' } });
    const result = await call('task_send', { to: ['api', 'web'], message: 'x', contextId: 'ctx-9' });
    expect(result).toEqual([
      { taskId: 'T-1', to: 'api', nudged: false, error: 'Could not nudge api: gone' },
      { taskId: 'T-2', to: 'web', nudged: true, warning: 'may be sitting unsent' },
    ]);
    expect(requests.map((r: Json) => r.params.message.contextId)).toEqual(['ctx-9', 'ctx-9']);
  });

  test('a list of recipients is one request each, without duplicates, in order', async () => {
    let n = 0;
    answer = () => rpcResult({ task: taskOf(`T-${++n}`) });
    const result = await call('task_send', { to: ['api', 'web', 'api', 'orchestrator'], message: 'x' });
    expect(result.map((r: Json) => r.to)).toEqual(['api', 'web', 'orchestrator']);
    expect(requests.map((r: Json) => r.path.split('/')[4]).sort()).toEqual(['api', 'orchestrator', 'web']);
    expect(result.every((r: Json) => r.nudged === false && r.taskId)).toBe(true);
  });

  test('a recipient the daemon refuses gets an error and no taskId; the others still go out', async () => {
    answer = (r) => r.path.includes('/logs/')
      ? rpcError(-32602, 'logs is a shell pane, not an agent; tasks go to agents.')
      : rpcResult({ task: taskOf('T-1'), nudge: { nudged: true } });
    const result = await call('task_send', { to: ['logs', 'api'], message: 'x' });
    expect(result).toEqual([
      { to: 'logs', nudged: false, error: 'logs is a shell pane, not an agent; tasks go to agents.' },
      { taskId: 'T-1', to: 'api', nudged: true },
    ]);
  });

  test('carries delivered and note for the orchestrator into the result, and leaves them out otherwise', async () => {
    answer = (r) => r.path.includes('/orchestrator/')
      ? rpcResult({ task: taskOf('T-1'), nudge: { nudged: false, delivered: 'events', note: 'Stored as submitted.' } })
      : rpcResult({ task: taskOf('T-2'), nudge: { nudged: true } });
    const result = await call('task_send', { to: ['orchestrator', 'api'], message: 'x' });
    expect(result).toEqual([
      { taskId: 'T-1', to: 'orchestrator', nudged: false, delivered: 'events', note: 'Stored as submitted.' },
      { taskId: 'T-2', to: 'api', nudged: true },
    ]);
  });

  test('a result without a nudge field counts as not nudged', async () => {
    answer = () => rpcResult({ task: taskOf('T-1') });
    expect(await call('task_send', { to: 'api', message: 'x' })).toEqual([{ taskId: 'T-1', to: 'api', nudged: false }]);
  });

  test('needs to and message', async () => {
    expect(await errorOf(call('task_send', { message: 'x' }))).toMatch(/to is required/);
    expect(await errorOf(call('task_send', { to: 'api' }))).toMatch(/message is required/);
    expect(await errorOf(call('task_send', { to: 'api', message: 5 }))).toMatch(/message must be a string/);
    expect(requests).toEqual([]);
  });
});

describe('task_send, messageFile', () => {
  test('the text of the file is the message, for the single and the batch form', async () => {
    const file = join(home, 'brief.md');
    writeFileSync(file, '\n  Implement retries.\nDone: tests pass.\n\n');
    let n = 0;
    answer = () => rpcResult({ task: taskOf(`T-${++n}`), nudge: { nudged: true } });
    await call('task_send', { to: 'api', messageFile: file });
    await call('task_send', { messages: [{ to: 'web', messageFile: file }, { to: 'api', message: 'inline' }] });
    expect(requests.map((r: Json) => r.params.message.parts[0].text).sort()).toEqual(['Implement retries.\nDone: tests pass.', 'Implement retries.\nDone: tests pass.', 'inline']);
  });

  test('message and messageFile together, a missing file and an empty file are errors, and nothing is sent', async () => {
    const empty = join(home, 'empty.md');
    writeFileSync(empty, ' \n');
    expect(await errorOf(call('task_send', { to: 'api', message: 'x', messageFile: empty }))).toMatch(/message or messageFile, not both/);
    expect(await errorOf(call('task_send', { to: 'api', messageFile: join(home, 'nope.md') }))).toMatch(/messageFile does not exist/);
    expect(await errorOf(call('task_send', { to: 'api', messageFile: empty }))).toMatch(/messageFile is empty/);
    expect(await errorOf(call('task_send', { messages: [{ to: 'api', messageFile: join(home, 'nope.md') }] }))).toMatch(/messages\[0\]\.messageFile does not exist/);
    expect(requests).toEqual([]);
  });
});

describe('task_send, batch form', () => {
  test('messages: each entry goes to its recipient with its own message', async () => {
    let n = 0;
    answer = () => rpcResult({ task: taskOf(`T-${++n}`), nudge: { nudged: true } });
    const result = await call('task_send', { messages: [{ to: 'api', message: 'do A' }, { to: 'web', message: 'do B' }] });
    expect(result).toEqual([
      { taskId: expect.any(String), to: 'api', nudged: true },
      { taskId: expect.any(String), to: 'web', nudged: true },
    ]);
    const byTarget = Object.fromEntries(requests.map((r: Json) => [r.path.split('/')[4], r.params.message.parts[0].text]));
    expect(byTarget).toEqual({ api: 'do A', web: 'do B' });
    expect(requests.every((r: Json) => r.method === 'SendMessage' && r.params.configuration.returnImmediately === true)).toBe(true);
  });

  test('an entry may name several recipients, or the same recipient may get two different messages', async () => {
    let n = 0;
    answer = () => rpcResult({ task: taskOf(`T-${++n}`) });
    const result = await call('task_send', { messages: [{ to: ['api', 'web'], message: 'both' }, { to: 'api', message: 'only api' }] });
    expect(result.map((r: Json) => r.to)).toEqual(['api', 'web', 'api']);
    expect(requests.map((r: Json) => r.params.message.parts[0].text).sort()).toEqual(['both', 'both', 'only api']);
  });

  test('an identical entry twice is sent once', async () => {
    answer = () => rpcResult({ task: taskOf('T-1') });
    const result = await call('task_send', { messages: [{ to: 'api', message: 'same' }, { to: 'api', message: 'same' }] });
    expect(result).toHaveLength(1);
  });

  test('one entry failing does not stop the others', async () => {
    answer = (r) => r.path.includes('/web/') ? rpcError(-32602, 'web is not a member of project team.') : rpcResult({ task: taskOf('T-1'), nudge: { nudged: true } });
    const result = await call('task_send', { messages: [{ to: 'web', message: 'x' }, { to: 'api', message: 'y' }] });
    expect(result).toEqual([
      { to: 'web', nudged: false, error: 'web is not a member of project team.' },
      { taskId: 'T-1', to: 'api', nudged: true },
    ]);
  });

  test('entries may have JSON-encoded recipients, and the single form can be used next to messages', async () => {
    let n = 0;
    answer = () => rpcResult({ task: taskOf(`T-${++n}`) });
    const result = await call('task_send', { to: 'web', message: 'plain', messages: [{ to: '["api"]', message: 'batch' }] });
    expect(result.map((r: Json) => r.to)).toEqual(['api', 'web']);
  });

  test('checks the entries before sending anything', async () => {
    expect(await errorOf(call('task_send', { messages: 'nope' }))).toMatch(/messages must be an array/);
    expect(await errorOf(call('task_send', { messages: ['x'] }))).toMatch(/messages\[0\] must be an object/);
    expect(await errorOf(call('task_send', { messages: [{ message: 'x' }] }))).toMatch(/messages\[0\]\.to is required/);
    expect(await errorOf(call('task_send', { messages: [{ to: 'api', message: 'x' }, { to: 'web' }] }))).toMatch(/messages\[1\]\.message is required/);
    expect(await errorOf(call('task_send', { messages: [] }))).toMatch(/to is required/);
    expect(requests).toEqual([]);
  });
});

describe('task_send, JSON-encoded to', () => {
  beforeEach(() => {
    let n = 0;
    answer = () => rpcResult({ task: taskOf(`T-${++n}`) });
  });

  test('a JSON string "p1" is decoded to the label', async () => {
    const result = await call('task_send', { to: '"api"', message: 'x' });
    expect(result.map((r: Json) => r.to)).toEqual(['api']);
    expect(lastRequest().path).toBe(new URL(memberHttpUrl(port, 'team', 'api')).pathname);
  });

  test('a JSON array ["p1","p2"] is decoded to the labels', async () => {
    const result = await call('task_send', { to: '["api","web"]', message: 'x' });
    expect(result.map((r: Json) => r.to)).toEqual(['api', 'web']);
  });

  test('a plain label, a real list and an unparsable string still work as before', async () => {
    expect((await call('task_send', { to: 'api', message: 'x' })).map((r: Json) => r.to)).toEqual(['api']);
    expect((await call('task_send', { to: ['api', 'web'], message: 'x' })).map((r: Json) => r.to)).toEqual(['api', 'web']);
    expect((await call('task_send', { to: '["api"', message: 'x' })).map((r: Json) => r.to)).toEqual(['["api"']);
  });
});

describe('task_reply', () => {
  test('looks up the assignee, then SendMessage with taskId at its URL; result is { taskId, state, ...nudge }', async () => {
    answer = (r) => r.method === 'agent/getTask'
      ? rpcResult({ id: 'T-3', from: 'orchestrator', to: 'api', state: 'input-required', history: [] })
      : rpcResult({ task: taskOf('T-3', 'TASK_STATE_WORKING'), nudge: { nudged: true, warning: 'w' } });
    const result = await call('task_reply', { taskId: 'T-3', message: 'Use Postgres' });
    expect(result).toEqual({ taskId: 'T-3', state: 'working', nudged: true, warning: 'w' });
    expect(requests.map((r: Json) => [r.method, r.path])).toEqual([
      ['agent/getTask', new URL(memberExecutorUrl(port, 'team', 'orchestrator')).pathname],
      ['SendMessage', new URL(memberHttpUrl(port, 'team', 'api')).pathname],
    ]);
    expect(requests[0].params).toEqual({ id: 'T-3', historyLength: 0 });
    expect(requests[1].params.message).toMatchObject({ taskId: 'T-3', role: 'ROLE_USER', parts: [{ text: 'Use Postgres' }] });
    expect(requests[1].params.configuration).toEqual({ returnImmediately: true });
  });

  test('errors from the daemon come back as their text, named errors with their name', async () => {
    answer = (r) => r.method === 'agent/getTask'
      ? rpcResult({ id: 'T-3', to: 'api' })
      : rpcError(-32004, 'T-3 is already completed; send a new task instead.');
    expect(await errorOf(call('task_reply', { taskId: 'T-3', message: 'x' }))).toBe('UnsupportedOperationError: T-3 is already completed; send a new task instead.');
    answer = () => rpcError(-32001, 'no task T-9 in project team.');
    expect(await errorOf(call('task_reply', { taskId: 'T-9', message: 'x' }))).toBe('TaskNotFoundError: no task T-9 in project team.');
  });

  test('needs taskId and message', async () => {
    expect(await errorOf(call('task_reply', { message: 'x' }))).toMatch(/taskId is required/);
    expect(await errorOf(call('task_reply', { taskId: 'T-1' }))).toMatch(/message is required/);
    expect(requests).toEqual([]);
  });
});

describe('task_cancel', () => {
  test('looks up the assignee, then CancelTask at its URL; the reason travels in metadata', async () => {
    answer = (r) => r.method === 'agent/getTask'
      ? rpcResult({ id: 'T-4', to: 'web' })
      : rpcResult({ ...taskOf('T-4', 'TASK_STATE_CANCELED'), nudge: { nudged: true } });
    const result = await call('task_cancel', { taskId: 'T-4', reason: 'no longer needed' });
    expect(result).toEqual({ taskId: 'T-4', state: 'canceled', nudged: true });
    expect(requests.map((r: Json) => r.method)).toEqual(['agent/getTask', 'CancelTask']);
    expect(requests[1].path).toBe(new URL(memberHttpUrl(port, 'team', 'web')).pathname);
    expect(requests[1].params).toEqual({ id: 'T-4', metadata: { reason: 'no longer needed' } });
  });

  test('without a reason there is no metadata, and a { task } result works too', async () => {
    answer = (r) => r.method === 'agent/getTask'
      ? rpcResult({ id: 'T-4', to: 'web' })
      : rpcResult({ task: taskOf('T-4', 'TASK_STATE_CANCELED') });
    expect(await call('task_cancel', { taskId: 'T-4' })).toEqual({ taskId: 'T-4', state: 'canceled', nudged: false });
    expect(requests[1].params).toEqual({ id: 'T-4' });
  });

  test('a refusal comes back as an error', async () => {
    answer = (r) => r.method === 'agent/getTask' ? rpcResult({ id: 'T-4', to: 'web' }) : rpcError(-32002, 'T-4 is already completed.');
    expect(await errorOf(call('task_cancel', { taskId: 'T-4' }))).toBe('TaskNotCancelableError: T-4 is already completed.');
    expect(await errorOf(call('task_cancel', {}))).toMatch(/taskId is required/);
  });
});

describe('the executor tools', () => {
  test('task_get: agent/getTask with id and historyLength; the result is passed through', async () => {
    const view = { id: 'T-1', contextId: 'c', from: 'orchestrator', to: 'api', state: 'working', history: [{ from: 'orchestrator', text: 'hi' }], artifacts: [] };
    answer = () => rpcResult(view);
    as(API);
    expect(await call('task_get', { taskId: 'T-1', historyLength: 2, projectId: 'team' })).toEqual(view);
    expect(lastRequest()).toMatchObject({ method: 'agent/getTask', params: { id: 'T-1', historyLength: 2 } });
    expect(lastRequest().path).toBe(new URL(memberExecutorUrl(port, 'team', 'api')).pathname);
    await call('task_get', { taskId: 'T-1' });
    expect(lastRequest().params).toEqual({ id: 'T-1', historyLength: 2 });
    await call('task_get', { taskId: 'T-1', historyLength: 0 });
    expect(lastRequest().params).toEqual({ id: 'T-1', historyLength: 0 });
  });

  test('task_list: agent/listTasks with the filters as given and the last message of each task by default; no createdAt, pageSize or empty nextPageToken', async () => {
    const page = { tasks: [{ id: 'T-2', createdAt: 't' }], nextPageToken: '', pageSize: 50, totalSize: 1 };
    answer = () => rpcResult(page);
    expect(await call('task_list', { state: 'working', from: 'orchestrator', pageSize: 10, includeArtifacts: true, pageToken: undefined, projectId: 'team' })).toEqual({ tasks: [{ id: 'T-2' }], totalSize: 1 });
    expect(lastRequest()).toMatchObject({ method: 'agent/listTasks', params: { state: 'working', from: 'orchestrator', pageSize: 10, includeArtifacts: true, historyLength: 1 } });
    expect(Object.keys(lastRequest().params).sort()).toEqual(['from', 'historyLength', 'includeArtifacts', 'pageSize', 'state']);
    await call('task_list');
    expect(lastRequest().params).toEqual({ historyLength: 1 });
    await call('task_list', { historyLength: 0 });
    expect(lastRequest().params).toEqual({ historyLength: 0 });
  });

  test('task_list keeps nextPageToken when there is another page', async () => {
    answer = () => rpcResult({ tasks: [], nextPageToken: 'abc', pageSize: 1, totalSize: 3 });
    expect(await call('task_list')).toEqual({ tasks: [], totalSize: 3, nextPageToken: 'abc' });
  });

  test('task_update leaves out nudged: false', async () => {
    answer = () => rpcResult({ taskId: 'T-1', state: 'working', nudged: false });
    as(API);
    expect(await call('task_update', { taskId: 'T-1', state: 'working' })).toEqual({ taskId: 'T-1', state: 'working' });
  });

  test('task_update: agent/updateTask with id, state, message and artifacts; the result is passed through', async () => {
    answer = () => rpcResult({ taskId: 'T-1', state: 'completed', nudged: true });
    as(API);
    const artifacts = [{ name: 'branch', text: 'feat/x' }];
    expect(await call('task_update', { taskId: 'T-1', state: 'completed', message: 'Done', artifacts })).toEqual({ taskId: 'T-1', state: 'completed', nudged: true });
    expect(lastRequest()).toMatchObject({ method: 'agent/updateTask', params: { id: 'T-1', state: 'completed', message: 'Done', artifacts } });
    expect(await errorOf(call('task_update', { state: 'working' }))).toMatch(/taskId is required/);
  });

  test('task_wait: agent/wait with the arguments as given; the result is passed through', async () => {
    const waited = { changed: [{ id: 'T-1', state: 'completed' }], cursor: 'abc' };
    answer = () => rpcResult(waited);
    expect(await call('task_wait', { taskIds: ['T-1'], returnWhen: 'all', timeoutSeconds: 5, cursor: 'old' })).toEqual(waited);
    expect(lastRequest()).toMatchObject({ method: 'agent/wait', params: { taskIds: ['T-1'], returnWhen: 'all', timeoutSeconds: 5, cursor: 'old' } });
  });

  test('daemon rules come back as the error text: plain for invalid params, named for A2A errors', async () => {
    answer = () => rpcError(-32602, 'Not allowed: only the assignee (api) can update T-1.');
    as(WEB);
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'working' }))).toBe('Not allowed: only the assignee (api) can update T-1.');
    answer = () => rpcError(-32001, 'no task T-9 in project team.');
    expect(await errorOf(call('task_get', { taskId: 'T-9' }))).toBe('TaskNotFoundError: no task T-9 in project team.');
  });

  test('a refused token is reported as such, and an HTTP error with its status', async () => {
    answer = () => ({ status: 401, body: { error: 'Invalid or revoked token' } });
    expect(await errorOf(call('task_list'))).toMatch(/refused your member token \(HTTP 401\)/);
    answer = () => ({ status: 500, body: { error: 'Internal error' } });
    expect(await errorOf(call('task_list'))).toMatch(/HTTP 500: Internal error/);
    answer = () => ({ status: 200, body: {} });
    expect(await errorOf(call('task_list'))).toMatch(/returned no result/);
  });
});
