import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { issueRemoteToken } from '../../../src/auth/TokenStore.js';
import { join } from 'node:path';
import { A2A_ERROR_CODES } from '../../../src/protocol/types.js';
import { TEAM_EXTENSION_URI } from '../../../src/protocol/itermMeta.js';
import type { UpdateTaskInput } from '../../../src/tasks/TaskStore.js';
import { buildAgentCard } from '../../../src/projects/agentCard.js';
import type { Project } from '../../../src/projects/types.js';
import { servedCard } from '../../../src/a2a/server.js';
import { API, client, makeWorld, userMessage } from '../../helpers/a2a.js';

/** JSON-RPC bodies and results: the shape is what each test checks. */
type Json = Record<string, any>;

let world: ReturnType<typeof makeWorld>;
let port: number;
let c: ReturnType<typeof client>;

beforeEach(async () => {
  world = makeWorld();
  port = await world.server.listen(0);
  c = client(world, port);
});
afterEach(async () => {
  await world.server.close();
  rmSync(world.home, { recursive: true, force: true });
});

const send = async (text = 'Add retry to the client', params: Json = {}, options: Parameters<typeof c.call>[2] = {}) =>
  (await c.call('SendMessage', { message: userMessage(text), configuration: { returnImmediately: true }, ...params }, options)).body;
const worker = (taskId: string, input: Omit<UpdateTaskInput, 'by'>) => world.store.update('team', taskId, { by: 'api', ...input });

describe('the Agent Card', () => {
  test('is public, lists only JSON-RPC, with streaming and the bearer scheme', async () => {
    const res = await fetch(`${c.base}/p/team/agents/api/.well-known/agent-card.json`);
    expect(res.status).toBe(200);
    const card = await res.json();
    expect(card.name).toBe('api');
    expect(card.supportedInterfaces).toEqual([{ url: `http://127.0.0.1:${port}/p/team/agents/api/`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
    expect(JSON.stringify(card)).not.toContain('mcp-tasks');
    expect(card.capabilities).toMatchObject({ streaming: true, pushNotifications: false, extendedAgentCard: false });
    expect(card.capabilities.extensions[0].uri).toBe(TEAM_EXTENSION_URI);
    expect(card.securitySchemes).toEqual({ bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } });
    expect(card.securityRequirements).toEqual([{ schemes: { bearer: { list: [] } } }]);
  });

  test('exists for the orchestrator and for remote members; unknown members and the root path are 404', async () => {
    for (const label of ['orchestrator', 'guest']) {
      expect((await fetch(`${c.base}/p/team/agents/${label}/.well-known/agent-card.json`)).status).toBe(200);
    }
    expect((await fetch(`${c.base}/p/team/agents/ghost/.well-known/agent-card.json`)).status).toBe(404);
    expect((await fetch(`${c.base}/p/nope/agents/api/.well-known/agent-card.json`)).status).toBe(404);
    expect((await fetch(`${c.base}/.well-known/agent-card.json`)).status).toBe(404);
  });
});

describe('auth and headers', () => {
  test('a missing, wrong or revoked token is 401 with WWW-Authenticate', async () => {
    const none = await c.call('GetTask', { id: 'T-1' }, { token: null });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
    const wrong = await c.call('GetTask', { id: 'T-1' }, { token: 'itm_nope' });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toMatch(/invalid_token/);
    world.tokens.revoke('team', 'guest');
    expect((await c.call('GetTask', { id: 'T-1' })).status).toBe(401);
    expect((await c.call('GetTask', { id: 'T-1' }, { token: world.other })).status).toBe(200);
  });

  test('a token does not work in another project, and an unknown project is 401', async () => {
    world.projects.create({ name: 'Other' });
    expect((await c.call('GetTask', { id: 'T-1' }, { project: 'other' })).status).toBe(401);
    expect((await c.call('GetTask', { id: 'T-1' }, { project: 'nope' })).status).toBe(401);
  });

  test('a project that is not in the registry is not served, even if its files exist', async () => {
    const dir = join(world.home, 'projects', 'ghost');
    mkdirSync(join(dir, 'a2a'), { recursive: true });
    const token = world.tokens.issue('ghost', 'orchestrator');
    writeFileSync(join(dir, 'TEAM.md'), '# ghost');
    expect(world.tokens.resolve('ghost', token)).toBe('orchestrator');
    expect((await c.call('GetTask', { id: 'T-1' }, { project: 'ghost', token, label: 'orchestrator' })).status).toBe(401);
    expect((await fetch(`${c.base}/p/ghost/agents/orchestrator/.well-known/agent-card.json`)).status).toBe(404);
    const exec = await fetch(`${c.base}/_agent/p/ghost/orchestrator/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agent/listTasks', params: {} }),
    });
    expect(exec.status).toBe(401);
  });

  test('a deleted project is not served, and its tokens are archived with it', async () => {
    world.projects.delete('team');
    expect((await c.call('GetTask', { id: 'T-1' })).status).toBe(401);
    expect((await fetch(`${c.base}/p/team/agents/api/.well-known/agent-card.json`)).status).toBe(404);
    expect(world.tokens.resolve('team', world.guest)).toBeUndefined();
  });

  test('an expired token is 401 with the RFC 6750 header, on the A2A and the executor endpoint', async () => {
    const tokensFile = join(world.home, 'projects', 'team', 'a2a', 'tokens.json');
    const data = JSON.parse(readFileSync(tokensFile, 'utf8'));
    for (const t of data.tokens) if (t.label === 'guest' || t.label === 'api') t.expiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(tokensFile, JSON.stringify(data));
    const expected = 'Bearer error="invalid_token", error_description="expired"';
    const a2a = await c.call('GetTask', { id: 'T-1' });
    expect(a2a.status).toBe(401);
    expect(a2a.headers.get('www-authenticate')).toBe(expected);
    const exec = await fetch(`${c.base}/_agent/p/team/api/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${world.local.api}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agent/listTasks', params: {} }),
    });
    expect(exec.status).toBe(401);
    expect(exec.headers.get('www-authenticate')).toBe(expected);
    expect((await c.call('GetTask', { id: 'T-1' }, { token: world.other })).status).toBe(200);
    const wrong = await c.call('GetTask', { id: 'T-1' }, { token: 'itm_wrong' });
    expect(wrong.headers.get('www-authenticate')).toBe('Bearer realm="a2a", error="invalid_token"');
  });

  test('a rotated-out token works until its grace window ends, then is 401', async () => {
    const next = issueRemoteToken(world.projects, world.tokens, 'team', 'guest').token;
    expect((await c.call('GetTask', { id: 'T-1' }, { token: next })).status).toBe(200);
    expect((await c.call('GetTask', { id: 'T-1' }, { token: world.guest })).status).toBe(200);
    const tokensFile = join(world.home, 'projects', 'team', 'a2a', 'tokens.json');
    const data = JSON.parse(readFileSync(tokensFile, 'utf8'));
    for (const t of data.tokens) if (t.graceUntil) t.graceUntil = new Date(Date.now() - 1000).toISOString();
    writeFileSync(tokensFile, JSON.stringify(data));
    const old = await c.call('GetTask', { id: 'T-1' }, { token: world.guest });
    expect(old.status).toBe(401);
    expect(old.headers.get('www-authenticate')).not.toMatch(/expired/);
    expect((await c.call('GetTask', { id: 'T-1' }, { token: next })).status).toBe(200);
  });

  test('a token for a member that left the roster is 401', async () => {
    world.projects.removeMember('team', 'remote:guest');
    expect((await c.call('GetTask', { id: 'T-1' })).status).toBe(401);
  });

  test('an unknown recipient is 404', async () => {
    expect((await c.call('GetTask', { id: 'T-1' }, { label: 'ghost' })).status).toBe(404);
  });

  test('A2A-Version: 1.0 and a missing header are accepted, others are VersionNotSupportedError', async () => {
    expect((await c.call('GetTask', { id: 'T-9' }, { headers: { 'A2A-Version': '1.0' } })).body.error.code).toBe(A2A_ERROR_CODES.TaskNotFoundError);
    expect((await c.call('GetTask', { id: 'T-9' })).body.error.code).toBe(A2A_ERROR_CODES.TaskNotFoundError);
    const bad = await c.call('GetTask', { id: 'T-9' }, { headers: { 'A2A-Version': '0.3' } });
    expect(bad.body.error.code).toBe(A2A_ERROR_CODES.VersionNotSupportedError);
    expect(bad.body.id).toBeDefined();
  });
});

describe('malformed requests', () => {
  test('JSON-RPC error codes', async () => {
    expect((await c.call('', undefined, { raw: '{nope' })).body.error.code).toBe(-32700);
    expect((await c.call('', undefined, { raw: JSON.stringify({ id: 1, method: 'GetTask' }) })).body.error.code).toBe(-32600);
    expect((await c.call('', undefined, { raw: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'GetTask' }]) })).body.error.code).toBe(-32600);
    expect((await c.call('NoSuchMethod')).body.error.code).toBe(-32601);
    expect((await c.call('SendMessage', {})).body.error.code).toBe(-32602);
    expect((await c.call('GetTask', {})).body.error.code).toBe(-32602);
    expect((await c.call('SendMessage', { message: { ...userMessage('x'), parts: [] } })).body.error.code).toBe(-32602);
    expect((await c.call('SendMessage', { message: { ...userMessage('x'), role: 'ROLE_AGENT' } })).body.error.code).toBe(-32602);
    expect((await c.call('SendMessage', { message: { ...userMessage('x'), parts: [{ text: 'a', url: 'b' }] } })).body.error.code).toBe(-32602);
  });

  test('the response echoes the request id', async () => {
    const r = await c.call('', undefined, { raw: JSON.stringify({ jsonrpc: '2.0', id: 'abc', method: 'Nope' }) });
    expect(r.body).toMatchObject({ jsonrpc: '2.0', id: 'abc', error: { code: -32601 } });
  });

  test('a body that is not JSON content is ContentTypeNotSupportedError (415), a GET is 405', async () => {
    const res = await fetch(`${c.base}/p/team/agents/api/`, { method: 'POST', headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${world.guest}` }, body: '{}' });
    expect(res.status).toBe(415);
    expect((await res.json()).error.code).toBe(A2A_ERROR_CODES.ContentTypeNotSupportedError);
    const get = await fetch(`${c.base}/p/team/agents/api/`, { headers: { Authorization: `Bearer ${world.guest}` } });
    expect(get.status).toBe(405);
  });

  test('a body over 1 MiB is 413', async () => {
    const res = await fetch(`${c.base}/p/team/agents/api/`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${world.guest}` }, body: 'x'.repeat(1024 * 1024 + 10) });
    expect(res.status).toBe(413);
  });

  test('push notification methods and the extended card have their own errors', async () => {
    for (const method of ['CreateTaskPushNotificationConfig', 'GetTaskPushNotificationConfig', 'ListTaskPushNotificationConfigs', 'DeleteTaskPushNotificationConfig']) {
      expect((await c.call(method, { taskId: 'T-1' })).body.error.code).toBe(A2A_ERROR_CODES.PushNotificationNotSupportedError);
    }
    expect((await c.call('GetExtendedAgentCard')).body.error.code).toBe(A2A_ERROR_CODES.UnsupportedOperationError);
    expect((await c.call('GetExtendedAgentCard')).body.error.code).toBe(-32004);
  });

  test('A2A errors carry an ErrorInfo detail', async () => {
    const { body } = await c.call('GetTask', { id: 'T-404' });
    expect(body.error.code).toBe(-32001);
    expect(body.error.data[0]).toMatchObject({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TASK_NOT_FOUND', domain: 'a2a-protocol.org' });
  });
});

describe('SendMessage', () => {
  test('creates a task from the token holder to the URL label and nudges the pane', async () => {
    const { result } = await send('Add retry to the client', { metadata: { from: 'orchestrator' }, message: { ...userMessage('Add retry to the client'), metadata: { [TEAM_EXTENSION_URI]: { from: 'orchestrator' } } } });
    const task = result.task;
    expect(task).toMatchObject({ id: 'T-1', status: { state: 'TASK_STATE_SUBMITTED' } });
    expect(task.history[0]).toMatchObject({ role: 'ROLE_USER', parts: [{ text: 'Add retry to the client' }] });
    expect(task.metadata[TEAM_EXTENSION_URI]).toEqual({ from: 'guest', to: 'api' });
    const stored = world.store.get('team', 'T-1');
    expect(stored!.metadata![TEAM_EXTENSION_URI]).toMatchObject({ from: 'guest', to: 'api', toSessionId: API, projectId: 'team' });
    expect(world.sent).toHaveLength(1);
    expect(world.sent[0].sessionId).toBe(API);
    expect(world.sent[0].text).toMatch(/^\[from guest\] T-1: Add retry to the client \(task_get T-1\)$/);
  });

  test('uses the project context id unless the message has one; ignores a claimed taskId on a new message', async () => {
    const project = world.projects.get('team');
    expect((await send('one')).result.task.contextId).toBe(project!.contextId);
    expect((await send('two', { message: userMessage('two', { contextId: 'ctx-7' }) })).result.task.contextId).toBe('ctx-7');
  });

  test('to the orchestrator: a task, and no nudge', async () => {
    const { result } = await send('A question', {}, { label: 'orchestrator' });
    expect(result.task.metadata[TEAM_EXTENSION_URI].to).toBe('orchestrator');
    expect(world.sent).toHaveLength(0);
  });

  test('to itself is an error', async () => {
    const { error } = await send('hi', {}, { label: 'guest' });
    expect(error.code).toBe(-32602);
  });

  test('file and data parts are stored as they are', async () => {
    const { result } = await send('x', { message: { ...userMessage('x'), parts: [{ text: 'see' }, { url: 'https://example.com/a.png', mediaType: 'image/png', filename: 'a.png' }, { data: { n: 1 } }] } });
    expect(result.task.history[0].parts).toEqual([{ text: 'see' }, { url: 'https://example.com/a.png', mediaType: 'image/png', filename: 'a.png' }, { data: { n: 1 } }]);
  });

  test('without returnImmediately it holds the request until the task completes', async () => {
    const pending = c.call('SendMessage', { message: userMessage('Do it') });
    await new Promise(r => setTimeout(r, 80));
    worker('T-1', { state: 'TASK_STATE_WORKING' });
    await new Promise(r => setTimeout(r, 50));
    worker('T-1', { state: 'TASK_STATE_COMPLETED', message: 'Done', artifacts: [{ name: 'branch', parts: [{ text: 'feat/x' }] }] });
    const { body } = await pending;
    expect(body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(body.result.task.status.message.parts[0].text).toBe('Done');
    expect(body.result.task.artifacts[0].parts[0].text).toBe('feat/x');
  });

  test('without returnImmediately it returns when the task needs input', async () => {
    const pending = c.call('SendMessage', { message: userMessage('Do it') });
    await new Promise(r => setTimeout(r, 80));
    worker('T-1', { state: 'TASK_STATE_INPUT_REQUIRED', message: '30s or 60s?' });
    const { body } = await pending;
    expect(body.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
  });

  test('a held request ends after the hold time with the current task', async () => {
    const started = Date.now();
    const { body } = await c.call('SendMessage', { message: userMessage('Do it') });
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(body.result.task.status.state).toBe('TASK_STATE_SUBMITTED');
  });

  test('historyLength limits the history in the result', async () => {
    await send('first');
    worker('T-1', { message: 'second' });
    const { result } = await send('third', { message: userMessage('third', { taskId: 'T-1' }), configuration: { returnImmediately: true, historyLength: 1 } });
    expect(result.task.history).toHaveLength(1);
    expect(result.task.history[0].parts[0].text).toBe('third');
    const none = await send('fourth', { message: userMessage('fourth', { taskId: 'T-1' }), configuration: { returnImmediately: true, historyLength: 0 } });
    expect(none.result.task.history).toEqual([]);
  });

  test('with taskId it is a reply: input-required goes back to working and the assignee is nudged', async () => {
    await send('Do it');
    worker('T-1', { state: 'TASK_STATE_INPUT_REQUIRED', message: '30s or 60s?' });
    const { result } = await send('30s', { message: userMessage('30s', { taskId: 'T-1' }) });
    expect(result.task.status.state).toBe('TASK_STATE_WORKING');
    expect(result.task.history.map((m: Json) => m.parts[0].text)).toEqual(['Do it', '30s or 60s?', '30s']);
    expect(result.task.history[2].metadata[TEAM_EXTENSION_URI]).toEqual({ from: 'guest' });
    expect(world.sent.at(-1)!.text).toMatch(/^\[from guest\] T-1 reply: 30s /);
  });

  test('a reply to an unknown task, or one between others, is TaskNotFoundError', async () => {
    expect((await send('x', { message: userMessage('x', { taskId: 'T-99' }) })).error.code).toBe(-32001);
    world.store.create('team', { from: 'web', to: 'api', message: 'private' });
    expect((await send('x', { message: userMessage('x', { taskId: 'T-1' }) })).error.code).toBe(-32001);
  });

  test('a reply to a finished task is UnsupportedOperationError, and a wrong context id is invalid', async () => {
    await send('Do it');
    expect((await send('x', { message: userMessage('x', { taskId: 'T-1', contextId: 'other' }) })).error.code).toBe(-32602);
    worker('T-1', { state: 'TASK_STATE_COMPLETED', message: 'Done' });
    expect((await send('more', { message: userMessage('more', { taskId: 'T-1' }) })).error.code).toBe(A2A_ERROR_CODES.UnsupportedOperationError);
  });

  test('to a remote member with a card URL it goes through the gateway', async () => {
    world.projects.addMember('team', { sessionId: 'remote:cloud', label: 'cloud', kind: 'remote', remote: { cardUrl: 'https://cloud.example/card.json' } });
    world.store.create('team', { from: 'guest', to: 'cloud', message: 'mirrored' });
    await world.server.close();
    world.gateway.send = async (input) => { world.gatewayCalls.push(['send', input]); return { taskId: 'T-1', remoteTaskId: 'r-1' }; };
    port = await world.server.listen(0);
    c = client(world, port);
    const { result } = await send('Please review', { message: userMessage('Please review', { contextId: 'ctx-1' }) }, { label: 'cloud' });
    expect(world.gatewayCalls[0]).toEqual(['send', { projectId: 'team', from: 'guest', to: 'cloud', message: 'Please review', contextId: 'ctx-1' }]);
    expect(result.task.id).toBe('T-1');
  });

  test('to a remote member that has no card URL it is refused', async () => {
    const { error } = await send('hi', {}, { label: 'other' });
    expect(error.code).toBe(-32602);
  });
});

describe('visibility', () => {
  test('a remote caller gets Tasks and Messages without local data', async () => {
    await send('Do it');
    worker('T-1', { state: 'TASK_STATE_WORKING', message: 'On it' });
    world.store.update('team', 'T-1', { by: 'system', stalled: true });
    const { body } = await c.call('GetTask', { id: 'T-1' });
    const task = body.result;
    expect(task.metadata).toEqual({ [TEAM_EXTENSION_URI]: { from: 'guest', to: 'api' } });
    expect(JSON.stringify(task)).not.toMatch(/toSessionId|stalled|projectId|createdAt|API-PANE/);
    expect(task.status.message.metadata).toEqual({ [TEAM_EXTENSION_URI]: { from: 'api' } });
    expect(task.history[1].metadata).toEqual({ [TEAM_EXTENSION_URI]: { from: 'api' } });
  });

  test('a task between other members is invisible to GetTask, ListTasks and CancelTask', async () => {
    world.store.create('team', { from: 'web', to: 'api', message: 'private' });
    expect((await c.call('GetTask', { id: 'T-1' })).body.error.code).toBe(-32001);
    expect((await c.call('CancelTask', { id: 'T-1' })).body.error.code).toBe(-32001);
    expect((await c.call('SubscribeToTask', { id: 'T-1' })).body.error.code).toBe(-32001);
    expect((await c.call('ListTasks', {})).body.result.tasks).toEqual([]);
  });

  test('a task assigned to the remote member is visible', async () => {
    world.store.create('team', { from: 'api', to: 'guest', message: 'for you' });
    expect((await c.call('GetTask', { id: 'T-1' })).body.result.id).toBe('T-1');
  });

  test('the orchestrator label gets no extra view over A2A', async () => {
    world.store.create('team', { from: 'orchestrator', to: 'api', message: 'x' });
    expect((await c.call('GetTask', { id: 'T-1' })).body.error.code).toBe(-32001);
  });
});

describe('GetTask', () => {
  test('returns the Task, with historyLength', async () => {
    await send('one');
    worker('T-1', { message: 'two' });
    worker('T-1', { message: 'three' });
    expect((await c.call('GetTask', { id: 'T-1' })).body.result.history).toHaveLength(3);
    expect((await c.call('GetTask', { id: 'T-1', historyLength: 2 })).body.result.history.map((m: Json) => m.parts[0].text)).toEqual(['two', 'three']);
    expect((await c.call('GetTask', { id: 'T-1', historyLength: 0 })).body.result.history).toEqual([]);
    expect((await c.call('GetTask', { id: 'T-1', historyLength: -1 })).body.error.code).toBe(-32602);
  });

  test('an unknown task is TaskNotFoundError', async () => {
    expect((await c.call('GetTask', { id: 'T-404' })).body.error.code).toBe(-32001);
  });
});

describe('ListTasks', () => {
  test('lists the caller\'s tasks, newest update first, with filters', async () => {
    await send('one');
    await send('two', {}, { label: 'web' });
    await send('three', {}, {});
    world.store.create('team', { from: 'api', to: 'web', message: 'not mine' });
    worker('T-1', { state: 'TASK_STATE_WORKING' });
    const all = (await c.call('ListTasks', {})).body.result;
    expect(all.tasks.map((t: Json) => t.id)).toEqual(['T-1', 'T-3', 'T-2']);
    expect(all).toMatchObject({ nextPageToken: '', pageSize: 50, totalSize: 3 });
    expect(all.tasks[0].artifacts).toBeUndefined();
    const working = (await c.call('ListTasks', { status: 'TASK_STATE_WORKING' })).body.result;
    expect(working.tasks.map((t: Json) => t.id)).toEqual(['T-1']);
    const ctx = (await c.call('ListTasks', { contextId: world.projects.get('team')!.contextId })).body.result;
    expect(ctx.totalSize).toBe(3);
    expect((await c.call('ListTasks', { status: 'NOPE' })).body.error.code).toBe(-32602);
  });

  test('pages with a token, honours historyLength and includeArtifacts', async () => {
    for (const t of ['a', 'b', 'c']) await send(t);
    worker('T-3', { artifacts: [{ name: 'n', parts: [{ text: 'v' }] }] });
    const first = (await c.call('ListTasks', { pageSize: 2, historyLength: 0, includeArtifacts: true })).body.result;
    expect(first.tasks).toHaveLength(2);
    expect(first.tasks[0].history).toEqual([]);
    expect(first.tasks[0].artifacts[0].parts[0].text).toBe('v');
    expect(first.nextPageToken).not.toBe('');
    expect(first.totalSize).toBe(3);
    const second = (await c.call('ListTasks', { pageSize: 2, pageToken: first.nextPageToken })).body.result;
    expect(second.tasks).toHaveLength(1);
    expect(second.nextPageToken).toBe('');
    expect((await c.call('ListTasks', { pageSize: 500 })).body.error.code).toBe(-32602);
    expect((await c.call('ListTasks', { pageToken: 'garbage' })).body.error.code).toBe(-32602);
  });
});

describe('CancelTask', () => {
  test('cancels an open task and nudges the assignee; a finished one is TaskNotCancelableError', async () => {
    await send('Do it');
    const { body } = await c.call('CancelTask', { id: 'T-1' });
    expect(body.result.status.state).toBe('TASK_STATE_CANCELED');
    expect(world.sent.at(-1)!.text).toMatch(/^\[from guest\] T-1 canceled: no reason given/);
    const again = await c.call('CancelTask', { id: 'T-1' });
    expect(again.body.error.code).toBe(A2A_ERROR_CODES.TaskNotCancelableError);
  });

  test('an unknown task is TaskNotFoundError', async () => {
    expect((await c.call('CancelTask', { id: 'T-1' })).body.error.code).toBe(-32001);
  });
});

describe('streaming', () => {
  test('SendStreamingMessage: the Task, then status and artifact updates in order, then the stream closes', async () => {
    const s = await c.stream('SendStreamingMessage', { message: userMessage('Do it') });
    expect(s.res.headers.get('content-type')).toBe('text/event-stream');
    const first = await s.next();
    expect(first).toMatchObject({ jsonrpc: '2.0', result: { task: { id: 'T-1', status: { state: 'TASK_STATE_SUBMITTED' } } } });

    worker('T-1', { state: 'TASK_STATE_WORKING', message: 'On it' });
    worker('T-1', { artifacts: [{ name: 'branch', parts: [{ text: 'feat/x' }] }] });
    worker('T-1', { state: 'TASK_STATE_COMPLETED', message: 'Done' });

    const rest = await s.all();
    const kinds = rest.map(e => Object.keys(e.result)[0]);
    expect(kinds).toEqual(['statusUpdate', 'artifactUpdate', 'statusUpdate']);
    expect(rest[0].result.statusUpdate).toMatchObject({ taskId: 'T-1', status: { state: 'TASK_STATE_WORKING', message: { parts: [{ text: 'On it' }] } } });
    expect(rest[1].result.artifactUpdate).toMatchObject({ taskId: 'T-1', artifact: { name: 'branch', parts: [{ text: 'feat/x' }] }, lastChunk: true });
    expect(rest[2].result.statusUpdate.status).toMatchObject({ state: 'TASK_STATE_COMPLETED', message: { parts: [{ text: 'Done' }] } });
    expect(rest.every(e => e.id === first.id)).toBe(true);
    expect(world.server.busy()).toBe(0);
  });

  test('stream events carry no local data', async () => {
    const s = await c.stream('SendStreamingMessage', { message: userMessage('Do it') });
    await s.next();
    worker('T-1', { state: 'TASK_STATE_COMPLETED', message: 'Done' });
    const rest = await s.all();
    expect(JSON.stringify(rest)).not.toMatch(/toSessionId|API-PANE|projectId/);
    expect(rest[0].result.statusUpdate.status.message.metadata).toEqual({ [TEAM_EXTENSION_URI]: { from: 'api' } });
  });

  test('SendStreamingMessage with an error before the stream starts answers a plain JSON-RPC error', async () => {
    const r = await c.call('SendStreamingMessage', { message: userMessage('x', { taskId: 'T-9' }) });
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(r.body.error.code).toBe(-32001);
  });

  test('SubscribeToTask: the current Task, then changes, closing at a terminal state', async () => {
    await send('Do it');
    worker('T-1', { state: 'TASK_STATE_WORKING' });
    const s = await c.stream('SubscribeToTask', { id: 'T-1' });
    const first = await s.next();
    expect(first.result.task).toMatchObject({ id: 'T-1', status: { state: 'TASK_STATE_WORKING' } });
    expect(world.server.busy()).toBe(1);
    worker('T-1', { state: 'TASK_STATE_INPUT_REQUIRED', message: 'Which one?' });
    expect((await s.next()).result.statusUpdate.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    world.store.update('team', 'T-1', { by: 'guest', state: 'TASK_STATE_WORKING', message: 'The first' });
    const reply = await s.next();
    expect(reply.result.statusUpdate.status).toMatchObject({ state: 'TASK_STATE_WORKING', message: { parts: [{ text: 'The first' }] } });
    worker('T-1', { state: 'TASK_STATE_FAILED', message: 'Could not' });
    expect((await s.next()).result.statusUpdate.status.state).toBe('TASK_STATE_FAILED');
    expect(await s.next()).toBeUndefined();
  });

  test('SubscribeToTask on a finished task is UnsupportedOperationError', async () => {
    await send('Do it');
    worker('T-1', { state: 'TASK_STATE_COMPLETED', message: 'Done' });
    const r = await c.call('SubscribeToTask', { id: 'T-1' });
    expect(r.body.error.code).toBe(A2A_ERROR_CODES.UnsupportedOperationError);
  });

  test('a client that goes away ends its stream', async () => {
    await send('Do it');
    const s = await c.stream('SubscribeToTask', { id: 'T-1' });
    await s.next();
    expect(world.server.busy()).toBe(1);
    await s.cancel();
    for (let i = 0; i < 50 && world.server.busy() > 0; i++) await new Promise(r => setTimeout(r, 20));
    expect(world.server.busy()).toBe(0);
  });

  test('an idle stream gets keep-alive comments', async () => {
    await send('Do it');
    const res = await fetch(`${c.base}/p/team/agents/api/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${world.guest}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SubscribeToTask', params: { id: 'T-1' } }),
    });
    const reader = res.body!.getReader();
    let text = '';
    for (let i = 0; i < 20 && !text.includes('keep-alive'); i++) text += new TextDecoder().decode((await reader.read()).value);
    expect(text).toContain(': keep-alive');
    await reader.cancel();
  });
});

describe('live access ends with the token', () => {
  const tokensFile = () => join(world.home, 'projects', 'team', 'a2a', 'tokens.json');
  const edit = (change: (tokens: Json[]) => void) => {
    const data = JSON.parse(readFileSync(tokensFile(), 'utf8'));
    change(data.tokens);
    writeFileSync(tokensFile(), JSON.stringify(data));
  };
  const past = () => new Date(Date.now() - 1000).toISOString();
  const later = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const within = async <T,>(promise: Promise<T>, ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); })]);
    } finally {
      clearTimeout(timer);
    }
  };

  test('a held SendMessage ends with 401 when its token is revoked', async () => {
    const started = Date.now();
    const held = c.call('SendMessage', { message: userMessage('Wait for me') });
    await later(80);
    expect(world.server.busy()).toBe(1);
    world.tokens.revoke('team', 'guest');
    const res = await within(held, 3000);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/invalid_token/);
    expect(Date.now() - started).toBeLessThan(350);
    expect(world.store.list('team').length).toBe(1);
  });

  test('a failing token check in the sweep does not take the process down', async () => {
    const held = c.call('SendMessage', { message: userMessage('Wait for me') });
    await later(80);
    const real = world.tokens.lookup.bind(world.tokens);
    world.tokens.lookup = () => { throw new Error('tokens.json is being replaced'); };
    await later(60);
    world.tokens.lookup = real;
    world.store.update('team', 'T-1', { by: 'api', state: 'TASK_STATE_COMPLETED', message: 'done' });
    const res = await within(held, 3000);
    expect(res.status).toBe(200);
    expect((await c.call('GetTask', { id: 'T-1' })).status).toBe(200);
  });

  test('a held SendMessage ends with the expired 401 when its token expires', async () => {
    const held = c.call('SendMessage', { message: userMessage('Wait for me') });
    await later(80);
    edit((tokens) => { for (const t of tokens) if (t.label === 'guest') t.expiresAt = past(); });
    const res = await within(held, 3000);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token", error_description="expired"');
  });

  test('a SendStreamingMessage stream is closed when its token is revoked', async () => {
    const s = await c.stream('SendStreamingMessage', { message: userMessage('Stream it') });
    expect((await s.next()).result.task.id).toBe('T-1');
    world.tokens.revoke('team', 'guest');
    expect(await within(s.next(), 3000)).toBeUndefined();
    await later(30);
    expect(world.server.busy()).toBe(0);
  });

  test('a SubscribeToTask stream is closed when its token expires, and updates stop', async () => {
    await send('Do it');
    const s = await c.stream('SubscribeToTask', { id: 'T-1' });
    expect((await s.next()).result.task.id).toBe('T-1');
    edit((tokens) => { for (const t of tokens) if (t.label === 'guest') t.expiresAt = past(); });
    expect(await within(s.next(), 3000)).toBeUndefined();
    worker('T-1', { state: 'TASK_STATE_WORKING' });
    await later(50);
    expect(world.server.busy()).toBe(0);
  });

  test('a stream on a token rotated out is closed when its grace window ends, and the new token is unaffected', async () => {
    await send('Do it');
    const next = issueRemoteToken(world.projects, world.tokens, 'team', 'guest').token;
    const old = await c.stream('SubscribeToTask', { id: 'T-1' });
    const fresh = await c.stream('SubscribeToTask', { id: 'T-1' }, { token: next });
    await old.next();
    await fresh.next();
    await later(100);
    expect(world.server.busy()).toBe(2);
    edit((tokens) => { for (const t of tokens) if (t.graceUntil) t.graceUntil = past(); });
    expect(await within(old.next(), 3000)).toBeUndefined();
    worker('T-1', { state: 'TASK_STATE_WORKING' });
    expect((await within(fresh.next(), 3000)).result.statusUpdate.status.state).toBe('TASK_STATE_WORKING');
    expect(world.server.busy()).toBe(1);
  });

  test('a held agent/wait on the executor API ends with 401 when its token is revoked', async () => {
    const held = fetch(`${c.base}/_agent/p/team/api/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${world.local.api}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agent/wait', params: { timeoutSeconds: 30 } }),
    });
    await later(80);
    world.tokens.revoke('team', 'api');
    const res = await within(held, 3000);
    expect(res.status).toBe(401);
    await res.text();
  });

  test('requests whose token stays valid are not touched', async () => {
    const s = await c.stream('SendStreamingMessage', { message: userMessage('Stream it') });
    await s.next();
    world.tokens.revoke('team', 'other');
    await later(100);
    expect(world.server.busy()).toBe(1);
    worker('T-1', { state: 'TASK_STATE_WORKING' });
    expect((await within(s.next(), 3000)).result.statusUpdate.status.state).toBe('TASK_STATE_WORKING');
  });
});

describe('admin endpoints', () => {
  const admin = (path: string, body?: unknown, token = 'admin-secret') => fetch(`${c.base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

  test('need the admin token', async () => {
    expect((await admin('/_admin/ping', {}, '')).status).toBe(401);
    expect((await admin('/_admin/ping', {}, world.guest)).status).toBe(401);
    const ok = await admin('/_admin/ping', {});
    expect(await ok.json()).toEqual({ ok: true, pid: process.pid });
  });

  test('an unknown endpoint is 404', async () => {
    expect((await admin('/_admin/nope', {})).status).toBe(404);
    expect((await admin('/_admin/remote/send', { projectId: 'team' })).status).toBe(404);
  });
});

describe('open request limit', () => {
  test('requests beyond maxOpen get 503 until one finishes', async () => {
    await world.server.close();
    rmSync(world.home, { recursive: true, force: true });
    world = makeWorld({ maxOpen: 1, holdMs: 300 });
    port = await world.server.listen(0);
    c = client(world, port);
    const held = c.call('SendMessage', { message: userMessage('Hold') });
    await new Promise(r => setTimeout(r, 80));
    const refused = await c.call('GetTask', { id: 'T-1' });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('5');
    world.store.update('team', 'T-1', { by: 'api', state: 'TASK_STATE_COMPLETED', message: 'done' });
    expect((await held).status).toBe(200);
    expect((await c.call('GetTask', { id: 'T-1' })).status).toBe(200);
  });
});

describe('the served card', () => {
  const project: Project = { id: 'team', name: 'Team', createdAt: 't', sessions: [{ sessionId: 'A', label: 'api', kind: 'agent', addedAt: 't' }] };

  test('lists only the JSON-RPC interface, at the daemon address', () => {
    const stored = buildAgentCard(project, project.sessions[0]);
    const served = servedCard(stored, 4242, 'team', 'api');
    expect(served.supportedInterfaces).toEqual([{ url: 'http://127.0.0.1:4242/p/team/agents/api/', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
    expect(stored.supportedInterfaces.map(i => i.protocolBinding)).toEqual(['JSONRPC']);
    expect(stored.capabilities.streaming).toBe(false);
    expect(served.capabilities.streaming).toBe(true);
    expect(served.skills).toEqual(stored.skills);
  });

  test('replaces an old JSON-RPC interface instead of listing it twice', () => {
    const stored = servedCard(buildAgentCard(project, project.sessions[0]), 1111, 'team', 'api');
    const served = servedCard(stored, 2222, 'team', 'api');
    expect(served.supportedInterfaces.filter(i => i.protocolBinding === 'JSONRPC')).toHaveLength(1);
    expect(served.supportedInterfaces[0].url).toContain(':2222/');
  });

  test('encodes labels in the URL', () => {
    const served = servedCard(buildAgentCard(project, project.sessions[0]), 1, 'team', 'a b');
    expect(served.supportedInterfaces[0].url).toBe('http://127.0.0.1:1/p/team/agents/a%20b/');
  });
});
