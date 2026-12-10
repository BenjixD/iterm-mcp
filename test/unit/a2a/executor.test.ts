import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import TaskStore from '../../../src/tasks/TaskStore.js';
import EventLog from '../../../src/events/EventLog.js';
import { A2A_ERROR_CODES } from '../../../src/protocol/types.js';
import { TEAM_EXTENSION_URI } from '../../../src/protocol/itermMeta.js';
import { memberExecutorUrl } from '../../../src/protocol/contracts.js';
import { startDaemon } from '../../../src/a2a/daemon.js';
import MailBox from '../../../src/tasks/MailBox.js';
import { TokenStore, issueRemoteToken } from '../../../src/auth/TokenStore.js';
import { userMessage } from '../../helpers/a2a.js';
import type { RemoteGateway } from '../../../src/protocol/contracts.js';

const ORCH = 'ORCH-PANE';
const API = 'API-PANE';
const WEB = 'WEB-PANE';

let home: string;
let projects: ProjectStore;
let store: TaskStore;
let log: EventLog;
let tokens: TokenStore;
let daemon: Awaited<ReturnType<typeof startDaemon>>;
let port: number;
let tok: Record<string, string>;
let n: number;

/** JSON-RPC bodies and results: the shape is what each test checks. */
type Json = Record<string, any>;

const gateway = (): RemoteGateway => ({
  send: async () => { throw new Error('UnsupportedOperationError: fake gateway'); },
  reply: async () => {},
  cancel: async () => {},
  resume: async () => {},
  following: () => 0,
  stop: async () => {},
});

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-exec-'));
  projects = new ProjectStore(home);
  store = new TaskStore(home);
  log = new EventLog(home);
  tokens = new TokenStore(home);
  projects.create({ name: 'Team', orchestratorSessionId: ORCH });
  projects.addMember('team', { sessionId: API, label: 'api', kind: 'agent' });
  projects.addMember('team', { sessionId: WEB, label: 'web', kind: 'agent' });
  tok = Object.fromEntries(['orchestrator', 'api', 'web'].map(label => [label, tokens.issue('team', label)]));
  tok.guest = issueRemoteToken(projects, tokens, 'team', 'guest').token;
  n = 0;
  daemon = await startDaemon({
    home, port: 0, createGateway: gateway, liveMembers: async () => false, monitor: false, agentPanes: false, idleMs: 60_000,
    pollMs: 10,
  });
  port = daemon.server.port;
});
afterEach(async () => {
  await daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

/** The tasks `label` has not read yet, as the daemon recorded them. */
const unread = (label: string) => new MailBox(home).unread('team', label).map(item => item.taskId);

/** Calls an executor method as `label` (its own token unless given). */
async function exec(method: string, params?: unknown, { label = 'api', token = tok[label] as string | null, project = 'team', headers = {}, raw, verb = 'POST' }: { label?: string; token?: string | null; project?: string; headers?: Record<string, string>; raw?: string; verb?: string } = {}) {
  const res = await fetch(memberExecutorUrl(port, project, label), {
    method: verb,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(verb === 'POST' ? { body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: ++n, method, ...(params ? { params } : {}) }) } : {}),
  });
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, headers: res.headers, body };
}
const ok = async (...args: Parameters<typeof exec>): Promise<Json> => {
  const { body } = await exec(...args);
  if (body.error) throw new Error(`${body.error.code}: ${body.error.message}`);
  return body.result;
};
const fail = async (...args: Parameters<typeof exec>) => (await exec(...args)).body.error;

/** T-1 orchestrator -> api, T-2 web -> api. */
const seed = () => {
  store.create('team', { from: 'orchestrator', to: 'api', toSessionId: API, message: 'build it' });
  store.create('team', { from: 'web', to: 'api', toSessionId: API, message: 'peer ask' });
};

describe('auth', () => {
  test('a missing or unknown token is 401 with WWW-Authenticate', async () => {
    const none = await exec('agent/listTasks', {}, { token: null });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
    const wrong = await exec('agent/listTasks', {}, { token: 'itm_nope' });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toMatch(/invalid_token/);
  });

  test("another member's token is refused for this label (403)", async () => {
    const r = await exec('agent/listTasks', {}, { label: 'api', token: tok.web });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/does not belong to api/);
    expect((await exec('agent/listTasks', {}, { label: 'orchestrator', token: tok.api })).status).toBe(403);
  });

  test('every local member and a remote member can use its own endpoint', async () => {
    for (const label of ['orchestrator', 'api', 'web', 'guest']) {
      expect((await ok('agent/listTasks', {}, { label })).tasks).toEqual([]);
    }
  });

  test('a revoked token, an unknown label and an unknown project are 401', async () => {
    tokens.revoke('team', 'web');
    expect((await exec('agent/listTasks', {}, { label: 'web' })).status).toBe(401);
    expect((await exec('agent/listTasks', {}, { label: 'ghost', token: tok.api })).status).toBe(401);
    expect((await exec('agent/listTasks', {}, { project: 'nope' })).status).toBe(401);
  });

  test('a member that left the roster is 401', async () => {
    projects.removeMember('team', WEB);
    expect((await exec('agent/listTasks', {}, { label: 'web' })).status).toBe(401);
  });

  test('is POST only, JSON only, and answers the request id', async () => {
    expect((await exec('', undefined, { verb: 'GET' })).status).toBe(405);
    const res = await fetch(memberExecutorUrl(port, 'team', 'api'), { method: 'POST', headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${tok.api}` }, body: '{}' });
    expect(res.status).toBe(415);
    const r = await exec('', undefined, { raw: JSON.stringify({ jsonrpc: '2.0', id: 'abc', method: 'agent/listTasks' }) });
    expect(r.body).toMatchObject({ jsonrpc: '2.0', id: 'abc', result: { tasks: [] } });
  });
});

describe('errors', () => {
  test('JSON-RPC error codes for malformed requests and unknown methods', async () => {
    expect((await exec('', undefined, { raw: '{nope' })).body.error.code).toBe(-32700);
    expect((await exec('', undefined, { raw: JSON.stringify({ id: 1, method: 'agent/listTasks' }) })).body.error.code).toBe(-32600);
    expect(await fail('agent/nothing')).toMatchObject({ code: -32601 });
    expect(await fail('GetTask', { id: 'T-1' })).toMatchObject({ code: -32601 });
    expect(await fail('agent/getTask', {})).toMatchObject({ code: -32602, message: 'id is required' });
    expect(await fail('agent/updateTask', {})).toMatchObject({ code: -32602 });
  });

  test('A2A names use their codes, with an ErrorInfo detail', async () => {
    const error = await fail('agent/getTask', { id: 'T-404' });
    expect(error.code).toBe(A2A_ERROR_CODES.TaskNotFoundError);
    expect(error.data[0]).toMatchObject({ reason: 'TASK_NOT_FOUND', domain: 'a2a-protocol.org' });
  });

  test('A2A-Version other than 1.0 is VersionNotSupportedError', async () => {
    const r = await exec('agent/listTasks', {}, { headers: { 'A2A-Version': '0.3' } });
    expect(r.body.error.code).toBe(A2A_ERROR_CODES.VersionNotSupportedError);
  });
});

describe('agent/getTask', () => {
  beforeEach(seed);

  test('returns the task_get view to the assignee, the sender and the orchestrator', async () => {
    await ok('agent/updateTask', { id: 'T-1', state: 'working', message: 'on it' });
    for (const label of ['api', 'orchestrator']) {
      const view = await ok('agent/getTask', { id: 'T-1' }, { label });
      expect(view).toMatchObject({ id: 'T-1', from: 'orchestrator', to: 'api', state: 'working' });
      expect(view.history.map((m: Json) => [m.from, m.text])).toEqual([['orchestrator', 'build it'], ['api', 'on it']]);
      expect(typeof view.createdAt).toBe('string');
    }
    expect((await ok('agent/getTask', { id: 'T-2' }, { label: 'web' })).from).toBe('web');
  });

  test('shows what the stripped A2A Task hides', async () => {
    store.update('team', 'T-1', { by: 'system', stalled: true });
    expect((await ok('agent/getTask', { id: 'T-1' })).stalled).toBe(true);
  });

  test('historyLength limits the history', async () => {
    await ok('agent/updateTask', { id: 'T-1', message: 'second' });
    expect((await ok('agent/getTask', { id: 'T-1', historyLength: 1 })).history.map((m: Json) => m.text)).toEqual(['second']);
    expect((await ok('agent/getTask', { id: 'T-1', historyLength: 0 })).history).toEqual([]);
    expect((await fail('agent/getTask', { id: 'T-1', historyLength: -1 })).code).toBe(-32602);
  });

  test('a third member is not allowed, a remote one too', async () => {
    const error = await fail('agent/getTask', { id: 'T-1' }, { label: 'web' });
    expect(error).toMatchObject({ code: -32602 });
    expect(error.message).toMatch(/Not allowed/);
    expect((await fail('agent/getTask', { id: 'T-1' }, { label: 'guest' })).message).toMatch(/Not allowed/);
  });
});

describe('agent/listTasks', () => {
  beforeEach(seed);

  test('lists what the caller sent or was assigned, the whole project for the orchestrator', async () => {
    store.create('team', { from: 'api', to: 'orchestrator', message: 'q' });
    expect((await ok('agent/listTasks', {}, { label: 'api' })).tasks.map((t: Json) => t.id).sort()).toEqual(['T-1', 'T-2', 'T-3']);
    expect((await ok('agent/listTasks', {}, { label: 'web' })).tasks.map((t: Json) => t.id)).toEqual(['T-2']);
    const all = await ok('agent/listTasks', {}, { label: 'orchestrator' });
    expect(all).toMatchObject({ nextPageToken: '', pageSize: 50, totalSize: 3 });
    expect(all.tasks[0]).toMatchObject({ from: expect.any(String), to: expect.any(String), state: 'submitted' });
    expect('artifacts' in all.tasks[0]).toBe(false);
  });

  test('filters, pages and includeArtifacts as task_list does', async () => {
    await ok('agent/updateTask', { id: 'T-1', state: 'completed', message: 'done', artifacts: [{ name: 'branch', text: 'feat/x' }] });
    expect((await ok('agent/listTasks', { state: 'completed' })).tasks.map((t: Json) => t.id)).toEqual(['T-1']);
    expect((await ok('agent/listTasks', { from: 'web' })).tasks.map((t: Json) => t.id)).toEqual(['T-2']);
    expect((await ok('agent/listTasks', { includeArtifacts: true, state: 'completed' })).tasks[0].artifacts[0]).toMatchObject({ name: 'branch', text: 'feat/x' });
    const first = await ok('agent/listTasks', { pageSize: 1 });
    expect(first.nextPageToken).not.toBe('');
    const second = await ok('agent/listTasks', { pageSize: 1, pageToken: first.nextPageToken });
    expect([first.tasks[0].id, second.tasks[0].id].sort()).toEqual(['T-1', 'T-2']);
    expect((await fail('agent/listTasks', { state: 'TASK_STATE_WORKING' })).message).toMatch(/state must be one of/);
    expect((await fail('agent/listTasks', { pageToken: 'garbage' })).message).toMatch(/Invalid pageToken/);
  });
});

describe('agent/updateTask', () => {
  beforeEach(seed);

  test('the assignee changes state; the orchestrator sender has no mail', async () => {
    expect(await ok('agent/updateTask', { id: 'T-1', state: 'working' })).toEqual({ taskId: 'T-1', state: 'working', nudged: false });
    expect(await ok('agent/updateTask', { id: 'T-1', state: 'completed', message: 'done, 14 tests pass' })).toEqual({ taskId: 'T-1', state: 'completed', nudged: false });
    expect(store.get('team', 'T-1')!.status.state).toBe('TASK_STATE_COMPLETED');
    expect(unread('orchestrator')).toEqual([]);
  });

  test('a worker sender has mail from the assignee', async () => {
    const r = await ok('agent/updateTask', { id: 'T-2', state: 'input-required', message: 'Cap: 30s or 60s?\nmore' });
    expect(r).toEqual({ taskId: 'T-2', state: 'input-required', nudged: false, queued: true });
    expect(unread('web')).toEqual(['T-2']);
  });

  test('artifacts become one-Part A2A Artifacts, written by the daemon', async () => {
    await ok('agent/updateTask', { id: 'T-1', state: 'completed', message: 'ok', artifacts: [{ name: 'branch', text: 'feat/retry' }, { name: 'stats', data: { passed: 14 } }] });
    expect(store.get('team', 'T-1')!.artifacts!.map(a => [a.name, a.parts])).toEqual([['branch', [{ text: 'feat/retry' }]], ['stats', [{ data: { passed: 14 } }]]]);
    expect(log.entries('team').filter(e => e.name === 'task.updated').at(-1)!.data).toMatchObject({ taskId: 'T-1', by: 'api' });
  });

  test('the task_update rules: assignee only, a message for some states, valid states, nothing empty, not finished', async () => {
    expect((await fail('agent/updateTask', { id: 'T-1', state: 'working' }, { label: 'orchestrator' })).message).toMatch(/only the assignee \(api\)/);
    expect((await fail('agent/updateTask', { id: 'T-1', state: 'working' }, { label: 'guest' })).message).toMatch(/only the assignee|Not allowed/);
    expect((await fail('agent/updateTask', { id: 'T-1', state: 'completed' })).message).toMatch(/needs a message/);
    expect((await fail('agent/updateTask', { id: 'T-1', state: 'canceled', message: 'x' })).message).toMatch(/state must be one of/);
    expect((await fail('agent/updateTask', { id: 'T-1' })).message).toMatch(/Nothing to update/);
    expect((await fail('agent/updateTask', { id: 'T-1', artifacts: [{ text: 'x' }] })).message).toMatch(/name is required/);
    await ok('agent/updateTask', { id: 'T-1', state: 'failed', message: 'nope' });
    expect((await fail('agent/updateTask', { id: 'T-1', state: 'working' })).code).toBe(A2A_ERROR_CODES.UnsupportedOperationError);
    expect((await fail('agent/updateTask', { id: 'T-9', state: 'working' })).code).toBe(A2A_ERROR_CODES.TaskNotFoundError);
  });
});

describe('agent/stopCheck', () => {
  test('gives a worker its unread pointer, then its open task, then nothing; a continuation gets nothing', async () => {
    const sent = await fetch(`http://127.0.0.1:${port}/p/team/agents/api/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.orchestrator}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: userMessage('do it'), configuration: { returnImmediately: true } } }),
    });
    expect(sent.status).toBe(200);
    expect(await ok('agent/stopCheck', { stopHookActive: true })).toEqual({});
    expect(await ok('agent/stopCheck', {})).toEqual({ reason: '[iterm-mcp] 1 task needs you (T-1): task_list' });
    await ok('agent/getTask', { id: 'T-1' });
    expect(await ok('agent/stopCheck', {})).toEqual({ reason: '[iterm-mcp] T-1 is open and you stopped: task_update it' });
    expect(await ok('agent/stopCheck', {})).toEqual({});
  });

  test('is the caller\'s own: the orchestrator has none', async () => {
    expect(await ok('agent/stopCheck', {}, { label: 'orchestrator' })).toEqual({});
  });
});

describe('agent/wait', () => {
  beforeEach(seed);

  test('returns at once with timedOut when nothing changes, and a cursor', async () => {
    const news = await ok('agent/wait', { timeoutSeconds: 0 }, { label: 'orchestrator' });
    expect(news.changed.map((t: Json) => t.id)).toEqual(['T-2']);
    const r = await ok('agent/wait', { cursor: news.cursor, timeoutSeconds: 0 }, { label: 'orchestrator' });
    expect(r).toMatchObject({ changed: [], timedOut: true });
    expect(typeof r.cursor).toBe('string');
  });

  test('holds the request until someone else changes a watched task', async () => {
    const first = await ok('agent/wait', { timeoutSeconds: 0 }, { label: 'orchestrator' });
    const pending = ok('agent/wait', { cursor: first.cursor, timeoutSeconds: 10 }, { label: 'orchestrator' });
    await new Promise(r => setTimeout(r, 80));
    await ok('agent/updateTask', { id: 'T-1', state: 'completed', message: 'all done', artifacts: [{ name: 'branch', text: 'feat/x' }] });
    const r = await pending;
    expect(r.timedOut).toBeUndefined();
    expect(r.changed).toEqual([{ id: 'T-1', from: 'orchestrator', to: 'api', state: 'completed', lastMessage: 'all done', artifacts: [{ name: 'branch', value: 'feat/x' }] }]);
  });

  test('taskIds, returnWhen and the assignee side: a worker waits for tasks assigned to it', async () => {
    const mine = await ok('agent/wait', { timeoutSeconds: 0 }, { label: 'api' });
    store.create('team', { from: 'orchestrator', to: 'api', message: 'new work' });
    const r = await ok('agent/wait', { cursor: mine.cursor, timeoutSeconds: 5 }, { label: 'api' });
    expect(r.changed.map((t: Json) => [t.id, t.state])).toEqual([['T-3', 'submitted']]);
    const done = await ok('agent/wait', { taskIds: ['T-1', 'T-2'], returnWhen: 'all', timeoutSeconds: 0 }, { label: 'api' });
    expect(done).toMatchObject({ timedOut: true, pending: ['T-1', 'T-2'] });
    expect((await fail('agent/wait', { taskIds: ['T-9'] })).code).toBe(A2A_ERROR_CODES.TaskNotFoundError);
    expect((await fail('agent/wait', { cursor: 'junk' })).message).toMatch(/Invalid cursor/);
    expect((await fail('agent/wait', { returnWhen: 'some' })).message).toMatch(/returnWhen/);
  });

  test('a client that hangs up ends the wait', async () => {
    const controller = new AbortController();
    const pending = fetch(memberExecutorUrl(port, 'team', 'api'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.api}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agent/wait', params: { timeoutSeconds: 30 } }),
      signal: controller.signal,
    }).catch(e => e);
    await new Promise(r => setTimeout(r, 100));
    expect(daemon.server.busy()).toBe(1);
    controller.abort();
    await pending;
    for (let i = 0; i < 50 && daemon.server.busy() > 0; i++) await new Promise(r => setTimeout(r, 20));
    expect(daemon.server.busy()).toBe(0);
  });
});

describe('local members on the A2A endpoint', () => {
  let id = 0;
  const a2a = async (label: string, method: string, params: unknown, as: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/p/team/agents/${label}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok[as]}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    return { status: res.status, body: await res.json() };
  };
  const send = (to: string, text: string, as: string, extra: Record<string, unknown> = {}) => a2a(to, 'SendMessage', { message: userMessage(text, extra), configuration: { returnImmediately: true } }, as);

  test("a local member's token is accepted, and the token decides the sender", async () => {
    const { status, body } = await send('web', 'Review the diff', 'api');
    expect(status).toBe(200);
    expect(body.result.task.metadata[TEAM_EXTENSION_URI]).toEqual({ from: 'api', to: 'web' });
    expect(store.get('team', 'T-1')!.metadata![TEAM_EXTENSION_URI]).toMatchObject({ from: 'api', to: 'web', toSessionId: WEB });
    expect(unread('web')).toEqual(['T-1']);
  });

  test('local callers get the nudge result next to the task; remote callers get the plain shape', async () => {
    const local = await send('web', 'one', 'api');
    expect(local.body.result.nudge).toEqual({ nudged: false, queued: true });
    const toOrch = await send('orchestrator', 'two', 'api');
    expect(toOrch.body.result.nudge).toEqual({ nudged: false, delivered: 'events', note: expect.stringContaining('task.updated events') });
    const remote = await send('web', 'three', 'guest');
    expect(remote.body.result.task.id).toBe('T-3');
    expect('nudge' in remote.body.result).toBe(false);
  });

  test('a reply and a cancel by a local member are unread mail for the assignee; metadata.reason is the reason', async () => {
    await send('web', 'one', 'api');
    await ok('agent/updateTask', { id: 'T-1', state: 'input-required', message: 'which?' }, { label: 'web' });
    await ok('agent/getTask', { id: 'T-1' }, { label: 'web' });
    expect(unread('web')).toEqual([]);
    const reply = await send('web', '60s', 'api', { taskId: 'T-1' });
    expect(reply.body.result.task.status.state).toBe('TASK_STATE_WORKING');
    expect(reply.body.result.nudge).toEqual({ nudged: false, queued: true });
    expect(unread('web')).toEqual(['T-1']);
    await ok('agent/getTask', { id: 'T-1' }, { label: 'web' });
    expect(unread('web')).toEqual([]);

    const cancel = await a2a('web', 'CancelTask', { id: 'T-1', metadata: { reason: 'plans changed' } }, 'api');
    expect(cancel.body.result.status.state).toBe('TASK_STATE_CANCELED');
    expect(cancel.body.result.nudge).toEqual({ nudged: false, queued: true });
    expect(unread('web')).toEqual(['T-1']);
    expect((store.get('team', 'T-1')!.status.message!.parts[0] as { text: string }).text).toBe('plans changed');
  });

  test('the orchestrator token reads any task; a worker sees only its own; the A2A view stays stripped', async () => {
    store.create('team', { from: 'web', to: 'api', toSessionId: API, message: 'private' });
    store.update('team', 'T-1', { by: 'system', stalled: true });
    const seen = await a2a('api', 'GetTask', { id: 'T-1' }, 'orchestrator');
    expect(seen.body.result.id).toBe('T-1');
    expect(JSON.stringify(seen.body.result)).not.toMatch(/stalled|toSessionId|PANE/);
    expect((await a2a('api', 'ListTasks', {}, 'orchestrator')).body.result.tasks).toHaveLength(1);
    expect((await a2a('api', 'GetTask', { id: 'T-1' }, 'guest')).body.error.code).toBe(A2A_ERROR_CODES.TaskNotFoundError);
  });

  test('a revoked local token is 401, and so is a token from another project', async () => {
    tokens.revoke('team', 'api');
    expect((await send('web', 'x', 'api')).status).toBe(401);
    projects.create({ name: 'Other' });
    const res = await fetch(`http://127.0.0.1:${port}/p/other/agents/orchestrator/`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.web}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ListTasks' }),
    });
    expect(res.status).toBe(401);
  });
});

describe('single writer', () => {
  test('the daemon writes and logs every change an executor call makes', async () => {
    seed();
    await ok('agent/updateTask', { id: 'T-1', state: 'working' });
    const events = log.entries('team').filter(e => e.name === 'task.updated');
    expect(events.map(e => [e.data.taskId, e.data.by])).toEqual([['T-1', 'orchestrator'], ['T-2', 'web'], ['T-1', 'api']]);
    expect(events.at(-1)!.data).toMatchObject({ status: { state: 'TASK_STATE_WORKING' } });
  });
});
