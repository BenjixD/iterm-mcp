import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import EventLog, { decodeCursor } from '../../../src/events/EventLog.js';
import TaskStore from '../../../src/tasks/TaskStore.js';
import MailBox from '../../../src/tasks/MailBox.js';
import TaskService, { toArtifactInput } from '../../../src/tasks/TaskService.js';
import type { RemoteGateway } from '../../../src/protocol/contracts.js';
import { toTaskStateName } from '../../../src/protocol/types.js';
import { buildCharter } from '../../../src/teams/charter.js';
import { parseTemplate } from '../../../src/teams/format.js';
import { TEAM_EXTENSION_URI } from '../../../src/protocol/itermMeta.js';

/** A tool result: JSON of whatever shape the tool returns. */
type Result = any;
type Args = Record<string, any>;

let home: string;
let projects: ProjectStore;
let log: EventLog;
let store: TaskStore;
let service: TaskService;
let label: string;
let exitedPanes: Set<string>;
let clock: number;

const ORCH = 'ORCH-PANE';
const API = 'API-PANE';
const WEB = 'WEB-PANE';
const SHELL = 'SHELL-PANE';

const as = (who: string) => { label = who; };
/** The task_* tool results, built from the service the way the daemon's callers do. */
const run = async (svc: TaskService, name: string, args: Args = {}): Promise<Result> => {
  const caller = svc.caller(args.projectId ?? 'team', label);
  switch (name) {
    case 'task_send': return svc.sendMany(caller, args);
    case 'task_get': return svc.get(caller, args);
    case 'task_list': return svc.list(caller, args);
    case 'task_update': return svc.update(caller, args);
    case 'task_wait': return svc.wait(caller, args);
    case 'task_reply': {
      const { task, nudge } = await svc.replyTo(caller, args.taskId, args.message);
      return { taskId: args.taskId, state: toTaskStateName(task.status.state), ...nudge };
    }
    case 'task_cancel': {
      const { task, nudge } = await svc.cancelAs(caller, args.taskId, args.reason);
      return { taskId: args.taskId, state: toTaskStateName(task.status.state), ...nudge };
    }
  }
};
const call = (name: string, args: Args = {}) => run(service, name, args);
const CONTEXT = '6f1c1d0e-7d0c-4a52-9a54-0e4f7d1a2b11';
/** Gives a project a contextId, as create_project does. */
const setContextId = (id: string, contextId: string | undefined) => {
  const file = join(home, 'projects.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.projects.find((p: { id: string }) => p.id === id).contextId = contextId;
  writeFileSync(file, JSON.stringify(data));
};
/** The stored task, and its iterm-mcp metadata. */
const stored = (id: string) => store.get('team', id)!;
const meta = (t: { metadata?: Record<string, unknown> }) => t.metadata![TEAM_EXTENSION_URI] as Record<string, unknown>;
const errorOf = async (promise: Promise<unknown>) => { try { await promise; } catch (e) { return (e as Error).message; } throw new Error('expected an error'); };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-tt-'));
  projects = new ProjectStore(home);
  log = new EventLog(home);
  store = new TaskStore(home);
  projects.create({ name: 'Team', orchestratorSessionId: ORCH });
  projects.addMember('team', { sessionId: API, label: 'api', kind: 'agent' });
  projects.addMember('team', { sessionId: WEB, label: 'web', kind: 'agent' });
  projects.addMember('team', { sessionId: SHELL, label: 'logs', kind: 'shell' });
  setContextId('team', CONTEXT);
  exitedPanes = new Set();
  clock = 0;
  as('orchestrator');
  service = new TaskService({
    store, projects, events: log,
    agentExited: async (sessionId: string) => exitedPanes.has(sessionId),
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
  });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** The tasks a member has not read yet. */
const unread = (label: string) => new MailBox(home).unread('team', label).map(item => item.taskId);

describe('caller identity', () => {
  test('is the label given, and a label in the arguments is ignored', async () => {
    as('api');
    const [r] = await call('task_send', { to: 'orchestrator', message: 'hi', from: 'orchestrator', label: 'web' });
    expect(meta(stored(r.taskId)).from).toBe('api');
    as('orchestrator');
    const [r2] = await call('task_send', { to: 'api', message: 'hi' });
    expect(meta(stored(r2.taskId)).from).toBe('orchestrator');
  });

  test('only members of the project can be callers', () => {
    expect(() => service.caller('team', 'ghost')).toThrow(/ghost is not a member of project team/);
    expect(() => service.caller('nope', 'api')).toThrow(/nope/);
    expect(service.caller('team', 'logs').label).toBe('logs');
  });

  test('a member that shares the orchestrator pane cannot be sent a task by the orchestrator, and is never typed into', async () => {
    projects.addMember('team', { sessionId: ORCH, label: 'lead', kind: 'agent' });
    const [r] = await call('task_send', { to: 'lead', message: 'x' });
    expect(r.error).toMatch(/yourself/);
    const [ok] = await call('task_send', { to: 'api', message: 'x' });
    expect(ok.taskId).toBe('T-1');
    expect(meta(stored('T-1')).from).toBe('orchestrator');
    expect(service.caller('team', 'orchestrator')).toMatchObject({ label: 'orchestrator', project: { id: 'team' } });
  });
});

describe('task_send', () => {
  test('creates a submitted task and keeps it unread for the assignee; nothing is typed', async () => {
    const [r] = await call('task_send', { to: 'api', message: 'Add retry to the billing client\nwith backoff' });
    expect(r).toEqual({ taskId: 'T-1', to: 'api', nudged: false, queued: true });
    expect(stored('T-1').status.state).toBe('TASK_STATE_SUBMITTED');
    expect(unread('api')).toEqual(['T-1']);
    expect(new MailBox(home).unread('team', 'api')[0]).toMatchObject({ sessionId: API, pushes: 0 });
    expect(meta(stored('T-1')).toSessionId).toBe(API);
  });

  test('to the orchestrator the result says it is delivered through events, so it does not look like a failed send', async () => {
    as('api');
    const [r] = await call('task_send', { to: 'orchestrator', message: 'blocked on the schema' });
    expect(r).toMatchObject({ taskId: 'T-1', to: 'orchestrator', nudged: false, delivered: 'events' });
    expect(r).not.toHaveProperty('error');
    expect(stored('T-1').status.state).toBe('TASK_STATE_SUBMITTED');
    expect(unread('orchestrator')).toEqual([]);
  });

  test('a worker result has no delivered or note', async () => {
    const [ok] = await call('task_send', { to: 'api', message: 'x' });
    expect(ok).not.toHaveProperty('delivered');
    expect(ok).not.toHaveProperty('note');
  });

  test('one task per recipient; never nudges the orchestrator', async () => {
    as('api');
    const out = await call('task_send', { to: ['orchestrator', 'web', 'web'], message: 'need a hand' });
    expect(out).toEqual([
      { taskId: 'T-1', to: 'orchestrator', nudged: false, delivered: 'events', note: expect.stringMatching(/task_wait and task\.updated events.*Not a failure/) },
      { taskId: 'T-2', to: 'web', nudged: false, queued: true },
    ]);
    expect(unread('web')).toEqual(['T-2']);
    expect(unread('orchestrator')).toEqual([]);
    expect(meta(stored('T-1')).toSessionId).toBeUndefined();
  });

  test('refuses yourself, non-members and shell panes, per recipient', async () => {
    as('api');
    const out = await call('task_send', { to: ['api', 'ghost', 'logs', 'web'], message: 'x' });
    expect(out.map((r: Result) => [r.to, r.taskId, Boolean(r.error)])).toEqual([['api', undefined, true], ['ghost', undefined, true], ['logs', undefined, true], ['web', 'T-1', false]]);
    expect(out[0].error).toMatch(/yourself/);
    expect(out[1].error).toMatch(/not a member/);
    expect(out[2].error).toMatch(/shell/);
    expect(unread('web')).toEqual(['T-1']);
  });

  test('a pane that shows a shell: the task is kept, still unread, and the reason reported', async () => {
    exitedPanes.add(API);
    const [r] = await call('task_send', { to: 'api', message: 'Implement slugify' });
    expect(unread('api')).toEqual(['T-1']);
    expect(r).toMatchObject({ taskId: 'T-1', to: 'api', nudged: false, queued: true, exited: true });
    expect(r.reason).toMatch(/shell/);
    expect(r.reason).toMatch(/relaunch_agent/);
    expect(store.get('team', 'T-1')?.status.state).toBe('TASK_STATE_SUBMITTED');
    expect(toTaskStateName(store.get('team', 'T-1')!.status.state)).toBe('submitted');
  });

  test('a reply, a cancel and a state change say the same about a pane that shows a shell, and a running agent has none', async () => {
    const [t] = await call('task_send', { to: 'api', message: 'x' });
    expect(t).not.toHaveProperty('exited');
    exitedPanes.add(API);
    const reply = await call('task_reply', { taskId: t.taskId, message: 'more detail' });
    expect(reply).toMatchObject({ nudged: false, exited: true });
    const cancel = await call('task_cancel', { taskId: t.taskId });
    expect(cancel).toMatchObject({ nudged: false, exited: true });
    exitedPanes.add(WEB);
    as('web');
    const [fromWeb] = await call('task_send', { to: 'api', message: 'y' });
    expect(fromWeb).toMatchObject({ nudged: false, exited: true });
    exitedPanes.delete(API);
    const [again] = await call('task_send', { to: 'api', message: 'z' });
    expect(again).toMatchObject({ nudged: false, queued: true });
    expect(again).not.toHaveProperty('exited');
  });

  test('requires a message and recipients', async () => {
    expect(await errorOf(call('task_send', { to: 'api' }))).toMatch(/message is required/);
    expect(await errorOf(call('task_send', { message: 'x' }))).toMatch(/to is required/);
  });

  test('never types into the orchestrator even if a member shares its pane', async () => {
    projects.addMember('team', { sessionId: ORCH, label: 'dup', kind: 'agent' });
    as('api');
    const [r] = await call('task_send', { to: 'dup', message: 'x' });
    expect(r.nudged).toBe(false);
    expect(r).not.toHaveProperty('queued');
    expect(unread('dup')).toEqual([]);
  });
});

describe('contextId and extensions', () => {
  test('task_send defaults contextId to the project contextId, and an explicit one wins', async () => {
    const out = await call('task_send', { to: ['api', 'web'], message: 'x' });
    expect(out.map((r: Result) => stored(r.taskId).contextId)).toEqual([CONTEXT, CONTEXT]);
    expect(stored('T-1').history![0].contextId).toBe(CONTEXT);
    const [r] = await call('task_send', { to: 'api', message: 'y', contextId: 'mine' });
    expect(stored(r.taskId).contextId).toBe('mine');
  });

  test('a project saved without a contextId gets one on load, and its tasks share it', async () => {
    setContextId('team', undefined);
    const [a] = await call('task_send', { to: 'api', message: 'x' });
    const [b] = await call('task_send', { to: 'api', message: 'y' });
    const ids = [a, b].map((r: Result) => stored(r.taskId).contextId);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toBe(ids[0]);
  });

  test('every message the tools write lists the team extension', async () => {
    await call('task_send', { to: 'api', message: 'brief' });
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'input-required', message: 'which?' });
    as('orchestrator');
    await call('task_reply', { taskId: 'T-1', message: 'this one' });
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    const t = stored('T-1');
    expect(t.history).toHaveLength(4);
    for (const m of [...t.history!, t.status.message!]) expect(m.extensions).toEqual([TEAM_EXTENSION_URI]);
    as('orchestrator');
    await call('task_send', { to: 'web', message: 'second' });
    await call('task_cancel', { taskId: 'T-2', reason: 'no longer needed' });
    for (const m of stored('T-2').history!) expect(m.extensions).toEqual([TEAM_EXTENSION_URI]);
  });
});

describe('reading clears unread mail', () => {
  beforeEach(async () => {
    await call('task_send', { to: ['api', 'web'], message: 'go' });
  });

  test('task_get clears that task for the reader only', async () => {
    as('api');
    await call('task_get', { taskId: 'T-1' });
    expect(unread('api')).toEqual([]);
    expect(unread('web')).toEqual(['T-2']);
  });

  test('task_list clears the tasks on the page', async () => {
    as('api');
    await call('task_send', { to: 'web', message: 'more' });
    as('web');
    await call('task_list', { pageSize: 1 });
    expect(unread('web')).toEqual(['T-2']);
    await call('task_list', {});
    expect(unread('web')).toEqual([]);
  });

  test('a change after the read is unread again, and the episode starts over', async () => {
    as('api');
    await call('task_get', { taskId: 'T-1' });
    new MailBox(home).pushed('team', 'api', ['T-1']);
    as('orchestrator');
    await call('task_reply', { taskId: 'T-1', message: 'also this' });
    expect(new MailBox(home).unread('team', 'api')[0]).toMatchObject({ taskId: 'T-1', pushes: 0 });
    as('api');
    await call('task_get', { taskId: 'T-1' });
    expect(unread('api')).toEqual([]);
  });

  test('task_wait results clear what they return', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'input-required', message: 'q' });
    as('orchestrator');
    await call('task_reply', { taskId: 'T-1', message: 'a' });
    as('api');
    expect(unread('api')).toEqual(['T-1']);
    const r = await call('task_wait', { timeoutSeconds: 0 });
    expect(r.changed.map((t: Result) => t.id)).toEqual(['T-1']);
    expect(unread('api')).toEqual([]);
  });

  test('the sender reads the result it was waiting for', async () => {
    as('web');
    const [peer] = await call('task_send', { to: 'api', message: 'peer ask' });
    as('api');
    await call('task_update', { taskId: peer.taskId, state: 'completed', message: 'done' });
    expect(unread('web')).toEqual(['T-2', peer.taskId]);
    as('web');
    await call('task_get', { taskId: peer.taskId });
    expect(unread('web')).toEqual(['T-2']);
  });

  test('finishing a task clears it for the assignee', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    expect(unread('api')).toEqual([]);
  });
});

describe('stopCheck (the Stop hook of a Claude worker)', () => {
  const check = (label: string, stopHookActive = false) => service.stopCheck(service.caller('team', label), stopHookActive);

  test('points at unread tasks and counts it as a pointer', async () => {
    await call('task_send', { to: 'api', message: 'one' });
    await call('task_send', { to: 'api', message: 'two' });
    expect(check('api')).toEqual({ reason: '[iterm-mcp] 2 tasks need you (T-1, T-2): task_list' });
    expect(new MailBox(home).unread('team', 'api').map(i => i.pushes)).toEqual([1, 1]);
    expect(check('api')).toEqual({ reason: '[iterm-mcp] 2 tasks need you (T-1, T-2): task_list' });
    as('api');
    await call('task_list', {});
    expect(check('api')).toEqual({ reason: '[iterm-mcp] T-1, T-2 are open and you stopped: task_update each' });
  });

  test('reminds once about open tasks it did not update; an update starts over', async () => {
    await call('task_send', { to: 'api', message: 'one' });
    as('api');
    await call('task_get', { taskId: 'T-1' });
    expect(check('api')).toEqual({ reason: '[iterm-mcp] T-1 is open and you stopped: task_update it' });
    expect(meta(stored('T-1')).stallNudged).toBe(true);
    expect(check('api')).toEqual({});
    await call('task_update', { taskId: 'T-1', state: 'working', message: 'on it' });
    expect(meta(stored('T-1')).stallNudged).toBeUndefined();
    expect(check('api')).toEqual({ reason: '[iterm-mcp] T-1 is open and you stopped: task_update it' });
  });

  test('says nothing for a task waiting on someone else, a finished one, or a task of another pane', async () => {
    await call('task_send', { to: 'api', message: 'one' });
    await call('task_send', { to: 'api', message: 'two' });
    await call('task_send', { to: 'api', message: 'three' });
    as('api');
    await call('task_list', {});
    await call('task_update', { taskId: 'T-1', state: 'input-required', message: 'q?' });
    await call('task_update', { taskId: 'T-2', state: 'completed', message: 'done' });
    store.update('team', 'T-3', { by: 'orchestrator', state: 'TASK_STATE_WORKING' });
    const task = stored('T-3');
    (task.metadata as Result)[TEAM_EXTENSION_URI].toSessionId = 'OLD-PANE';
    writeFileSync(join(home, 'projects', 'team', 'tasks', 'T-3.json'), JSON.stringify(task));
    expect(check('api')).toEqual({});
  });

  test('nothing during a continuation the hook caused, or for the orchestrator, a shell or a remote member', async () => {
    await call('task_send', { to: 'api', message: 'one' });
    expect(check('api', true)).toEqual({});
    expect(new MailBox(home).unread('team', 'api')[0].pushes).toBe(0);
    as('api');
    await call('task_send', { to: 'orchestrator', message: 'q' });
    expect(check('orchestrator')).toEqual({});
    expect(check('logs')).toEqual({});
  });
});

describe('task_get', () => {
  beforeEach(async () => {
    await call('task_send', { to: 'api', message: 'first' });
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'working', message: 'on it' });
    await call('task_update', { taskId: 'T-1', state: 'input-required', message: 'which one?' });
  });

  test('shows short state, history and artifacts to sender, assignee and orchestrator', async () => {
    for (const p of ['orchestrator', 'api']) {
      as(p);
      const t = await call('task_get', { taskId: 'T-1' });
      expect(t).toMatchObject({ id: 'T-1', from: 'orchestrator', to: 'api', state: 'input-required' });
      expect(t.history.map((m: Result) => [m.from, m.text])).toEqual([['orchestrator', 'first'], ['api', 'on it'], ['api', 'which one?']]);
    }
  });

  test('historyLength limits to the latest messages', async () => {
    expect((await call('task_get', { taskId: 'T-1', historyLength: 1 })).history.map((m: Result) => m.text)).toEqual(['which one?']);
    expect((await call('task_get', { taskId: 'T-1', historyLength: 0 })).history).toEqual([]);
    expect(await errorOf(call('task_get', { taskId: 'T-1', historyLength: -1 }))).toMatch(/historyLength/);
  });

  test('is denied to a third member, and an unknown task is TaskNotFoundError', async () => {
    as('web');
    expect(await errorOf(call('task_get', { taskId: 'T-1' }))).toMatch(/Not allowed/);
    expect(await errorOf(call('task_get', { taskId: 'T-9' }))).toMatch(/TaskNotFoundError/);
  });

  test('the sender, when a worker, can read it too', async () => {
    as('web');
    const [r] = await call('task_send', { to: 'api', message: 'peer ask' });
    as('web');
    expect((await call('task_get', { taskId: r.taskId })).from).toBe('web');
  });
});

describe('task_update', () => {
  beforeEach(async () => {
    await call('task_send', { to: 'api', message: 'build it' });
    as('api');
  });

  test('only the assignee may update, not the sender or the orchestrator', async () => {
    as('orchestrator');
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'working' }))).toMatch(/only the assignee \(api\)/);
    as('web');
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'working' }))).toMatch(/only the assignee/);
  });

  test('working changes state without a nudge', async () => {
    const r = await call('task_update', { taskId: 'T-1', state: 'working' });
    expect(r).toEqual({ taskId: 'T-1', state: 'working', nudged: false });
    expect(unread('orchestrator')).toEqual([]);
  });

  test.each(['input-required', 'auth-required', 'completed', 'failed', 'rejected'])('%s needs a message', async (state) => {
    expect(await errorOf(call('task_update', { taskId: 'T-1', state }))).toMatch(/needs a message/);
  });

  test('rejects an unknown or non-assignable state and an empty update', async () => {
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'canceled', message: 'x' }))).toMatch(/state must be one of/);
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'submitted' }))).toMatch(/state must be one of/);
    expect(await errorOf(call('task_update', { taskId: 'T-1' }))).toMatch(/Nothing to update/);
  });

  test('a worker sender gets the change as unread mail; the orchestrator never does', async () => {
    as('web');
    const [peer] = await call('task_send', { to: 'api', message: 'peer ask' });
    as('api');
    const r = await call('task_update', { taskId: peer.taskId, state: 'input-required', message: 'Backoff cap: 30s or 60s?\nsecond line' });
    expect(r).toEqual({ taskId: 'T-2', state: 'input-required', nudged: false, queued: true });
    expect(unread('web')).toEqual(['T-2']);

    const r1 = await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done, 14 tests pass' });
    expect(r1).toEqual({ taskId: 'T-1', state: 'completed', nudged: false });
    expect(unread('orchestrator')).toEqual([]);
  });

  test.each(['auth-required', 'completed', 'failed', 'rejected'])('%s is unread mail for a worker sender', async (state) => {
    as('web');
    const [peer] = await call('task_send', { to: 'api', message: 'peer ask' });
    as('api');
    await call('task_update', { taskId: peer.taskId, state, message: 'because' });
    expect(unread('web')).toEqual(['T-2']);
  });

  test('artifacts become one-Part A2A Artifacts', async () => {
    await call('task_update', {
      taskId: 'T-1', state: 'completed', message: 'ok',
      artifacts: [
        { name: 'branch', text: 'feat/retry' },
        { name: 'report', description: 'CI', url: 'https://ci.example/1' },
        { name: 'stats', data: { passed: 14 } },
      ],
    });
    const { artifacts } = stored('T-1');
    expect(artifacts!.map((a: Result) => [a.name, a.parts])).toEqual([
      ['branch', [{ text: 'feat/retry' }]],
      ['report', [{ url: 'https://ci.example/1' }]],
      ['stats', [{ data: { passed: 14 } }]],
    ]);
    expect(artifacts![1].description).toBe('CI');
    const view = (await call('task_get', { taskId: 'T-1' })).artifacts;
    expect(view[0]).toEqual({ name: 'branch', text: 'feat/retry' });
    expect(view[1]).toEqual({ name: 'report', description: 'CI', parts: [{ url: 'https://ci.example/1' }] });
    expect(view[2]).toEqual({ name: 'stats', parts: [{ data: { passed: 14 } }] });
  });

  test('artifacts need a name and exactly one of text, url, data', () => {
    expect(() => toArtifactInput({ text: 'x' }, 0)).toThrow(/name is required/);
    expect(() => toArtifactInput({ name: 'a' }, 0)).toThrow(/exactly one/);
    expect(() => toArtifactInput({ name: 'a', text: 'x', url: 'y' }, 0)).toThrow(/exactly one/);
  });

  test('a finished task cannot be updated (UnsupportedOperationError)', async () => {
    await call('task_update', { taskId: 'T-1', state: 'failed', message: 'nope' });
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'working' }))).toMatch(/UnsupportedOperationError/);
  });
});

describe('task_reply', () => {
  beforeEach(async () => {
    await call('task_send', { to: 'api', message: 'build it' });
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'input-required', message: 'which?' });
    as('orchestrator');
  });

  test('adds the message, puts an input-required task back to working and keeps it unread for the assignee', async () => {
    const r = await call('task_reply', { taskId: 'T-1', message: '60s\nplease' });
    expect(r).toEqual({ taskId: 'T-1', state: 'working', nudged: false, queued: true });
    expect(unread('api')).toEqual(['T-1']);
    expect((stored('T-1').history!.at(-1)!.parts[0] as { text: string }).text).toBe('60s\nplease');
  });

  test('keeps a working task working', async () => {
    await call('task_reply', { taskId: 'T-1', message: 'a' });
    expect((await call('task_reply', { taskId: 'T-1', message: 'b' })).state).toBe('working');
  });

  test('a worker sender may reply; the assignee and third members may not', async () => {
    as('web');
    const [peer] = await call('task_send', { to: 'api', message: 'peer ask' });
    as('api');
    await call('task_update', { taskId: peer.taskId, state: 'input-required', message: 'q' });
    as('web');
    expect((await call('task_reply', { taskId: peer.taskId, message: 'a' })).queued).toBe(true);
    expect(unread('api')).toContain('T-2');
    as('api');
    expect(await errorOf(call('task_reply', { taskId: peer.taskId, message: 'x' }))).toMatch(/Not allowed: only the sender \(web\)/);
    as('logs');
    expect(await errorOf(call('task_reply', { taskId: peer.taskId, message: 'x' }))).toMatch(/Not allowed/);
    projects.addMember('team', { sessionId: 'OTHER', label: 'ops', kind: 'agent' });
    as('ops');
    expect(await errorOf(call('task_reply', { taskId: peer.taskId, message: 'x' }))).toMatch(/Not allowed/);
  });

  test('fails on a terminal task with UnsupportedOperationError', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as('orchestrator');
    expect(await errorOf(call('task_reply', { taskId: 'T-1', message: 'more' }))).toMatch(/UnsupportedOperationError/);
  });

  test('keeps nothing for the orchestrator when a worker task to it gets a reply from it', async () => {
    as('api');
    const [r] = await call('task_send', { to: 'orchestrator', message: 'q' });
    as('orchestrator');
    expect(await errorOf(call('task_reply', { taskId: r.taskId, message: 'x' }))).toMatch(/assignee.*task_update \(state: completed, message/);
    expect(unread('orchestrator')).toEqual([]);
    await call('task_update', { taskId: r.taskId, state: 'completed', message: 'answer' });
    as('api');
    expect((await call('task_get', { taskId: r.taskId })).state).toBe('completed');
  });
});

describe('task_cancel', () => {
  beforeEach(async () => {
    await call('task_send', { to: 'api', message: 'build it' });
  });

  test('cancels and keeps the cancellation unread for the assignee', async () => {
    const r = await call('task_cancel', { taskId: 'T-1', reason: 'plans changed' });
    expect(r).toEqual({ taskId: 'T-1', state: 'canceled', nudged: false, queued: true });
    expect(unread('api')).toEqual(['T-1']);
  });

  test('only the sender and the orchestrator may cancel; a finished task is TaskNotCancelableError', async () => {
    as('api');
    expect(await errorOf(call('task_cancel', { taskId: 'T-1' }))).toMatch(/Not allowed/);
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as('orchestrator');
    expect(await errorOf(call('task_cancel', { taskId: 'T-1' }))).toMatch(/TaskNotCancelableError/);
  });

  test('a worker sender cancels its own task', async () => {
    as('web');
    const [r] = await call('task_send', { to: 'api', message: 'peer' });
    expect((await call('task_cancel', { taskId: r.taskId })).state).toBe('canceled');
    expect(unread('api')).toContain('T-2');
  });
});

describe('task_wait', () => {
  beforeEach(async () => {
    await call('task_send', { to: ['api', 'web'], message: 'go' });
  });

  test('returns when a watched task changes, with a compact result and a cursor', async () => {
    const first = await call('task_wait', { timeoutSeconds: 0 });
    expect(first.timedOut).toBe(true);
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'all done', artifacts: [{ name: 'branch', text: 'feat/x' }] });
    as('orchestrator');
    const r = await call('task_wait', { cursor: first.cursor });
    expect(r.timedOut).toBeUndefined();
    expect(r.changed).toEqual([{ id: 'T-1', from: 'orchestrator', to: 'api', state: 'completed', lastMessage: 'all done', artifacts: [{ name: 'branch', value: 'feat/x' }] }]);
    expect(r.changed[0].history).toBeUndefined();
    expect(decodeCursor(r.cursor)!.team).toBe(log.lastSeq('team'));
    const again = await call('task_wait', { cursor: r.cursor, timeoutSeconds: 0 });
    expect(again.changed).toEqual([]);
  });

  test('wakes during the wait when a change arrives', async () => {
    let polls = 0;
    service = new TaskService({
      store, projects, events: log, now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (++polls === 3) { const p = label; as('web'); await call('task_update', { taskId: 'T-2', state: 'working' }); as(p); }
      },
    });
    const r = await call('task_wait', { timeoutSeconds: 30 });
    expect(r.changed.map((t: Result) => [t.id, t.state])).toEqual([['T-2', 'working']]);
    expect(clock).toBeLessThan(5000);
  });

  test('times out after the asked time, capped at 60 seconds, and still returns a cursor', async () => {
    const r = await call('task_wait', { timeoutSeconds: 5 });
    expect(r).toMatchObject({ changed: [], timedOut: true });
    expect(clock).toBe(5000);
    expect(typeof r.cursor).toBe('string');
    clock = 0;
    await call('task_wait', { timeoutSeconds: 600 });
    expect(clock).toBe(60000);
    clock = 0;
    await call('task_wait', {});
    expect(clock).toBe(50000);
  });

  test("ignores the caller's own changes", async () => {
    const w = await call('task_wait', { timeoutSeconds: 0 });
    await call('task_send', { to: 'api', message: 'another' });
    await call('task_reply', { taskId: 'T-1', message: 'hey' });
    const r = await call('task_wait', { cursor: w.cursor, timeoutSeconds: 0 });
    expect(r.changed).toEqual([]);
  });

  test('without a cursor, starts after the caller\'s last own change so news in between is not missed', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'quick' });
    as('orchestrator');
    const r = await call('task_wait', { timeoutSeconds: 0 });
    expect(r.changed.map((t: Result) => t.id)).toEqual(['T-1']);
    const after = await call('task_wait', { cursor: r.cursor, timeoutSeconds: 0 });
    expect(after.changed).toEqual([]);
  });

  test('a worker watches what it sent or was assigned, not other tasks', async () => {
    as('api');
    const mine = await call('task_wait', { timeoutSeconds: 0 });
    as('web');
    await call('task_update', { taskId: 'T-2', state: 'completed', message: 'web done' });
    as('api');
    expect((await call('task_wait', { cursor: mine.cursor, timeoutSeconds: 0 })).changed).toEqual([]);
    as('orchestrator');
    await call('task_reply', { taskId: 'T-1', message: 'psst' });
    as('api');
    expect((await call('task_wait', { cursor: mine.cursor, timeoutSeconds: 0 })).changed.map((t: Result) => t.id)).toEqual(['T-1']);
  });

  test('an orchestrator wakes for a new task sent to it', async () => {
    const w = await call('task_wait', { timeoutSeconds: 0 });
    as('web');
    await call('task_send', { to: 'orchestrator', message: 'need a decision' });
    as('orchestrator');
    const r = await call('task_wait', { cursor: w.cursor, timeoutSeconds: 0 });
    expect(r.changed).toMatchObject([{ id: 'T-3', from: 'web', to: 'orchestrator', state: 'submitted', lastMessage: 'need a decision' }]);
  });

  test('taskIds limits what is watched, and an already finished task returns at once', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as('web');
    await call('task_update', { taskId: 'T-2', state: 'working' });
    as('orchestrator');
    const w = await call('task_wait', { taskIds: ['T-2'], timeoutSeconds: 0, cursor: await call('task_wait', { timeoutSeconds: 0 }).then(x => x.cursor) });
    expect(w.changed).toEqual([]);
    const done = await call('task_wait', { taskIds: ['T-1'], timeoutSeconds: 0 });
    expect(done.changed.map((t: Result) => [t.id, t.state])).toEqual([['T-1', 'completed']]);
    const cursor = (await call('task_wait', { timeoutSeconds: 0 })).cursor;
    const both = await call('task_wait', { taskIds: ['T-1', 'T-2'], timeoutSeconds: 0, cursor });
    expect(both.changed).toEqual([]);
    expect(both.pending).toEqual(['T-2']);
    expect(await errorOf(call('task_wait', { taskIds: ['T-9'] }))).toMatch(/TaskNotFoundError/);
  });

  test('returnWhen all waits until every watched task is finished or needs input', async () => {
    const w = await call('task_wait', { timeoutSeconds: 0 });
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'a' });
    as('orchestrator');
    const partial = await call('task_wait', { returnWhen: 'all', cursor: w.cursor, timeoutSeconds: 3 });
    expect(partial.timedOut).toBe(true);
    expect(partial.pending).toEqual(['T-2']);
    expect(partial.changed.map((t: Result) => t.id)).toEqual(['T-1']);
    as('web');
    await call('task_update', { taskId: 'T-2', state: 'input-required', message: 'q?' });
    as('orchestrator');
    const full = await call('task_wait', { returnWhen: 'all', timeoutSeconds: 3 });
    expect(full.timedOut).toBeUndefined();
    expect(full.changed.map((t: Result) => [t.id, t.state])).toEqual([['T-2', 'input-required']]);
  });

  test('returnWhen all still notices tasks finishing during the wait', async () => {
    let polls = 0;
    service = new TaskService({
      store, projects, events: log, now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (++polls === 5) {
          const p = label;
          as('api'); await call('task_update', { taskId: 'T-1', state: 'completed', message: 'a' });
          as('web'); await call('task_update', { taskId: 'T-2', state: 'completed', message: 'b' });
          as(p);
        }
      },
    });
    const r = await call('task_wait', { returnWhen: 'all', timeoutSeconds: 30 });
    expect(r.timedOut).toBeUndefined();
    expect(r.changed.map((t: Result) => [t.id, t.state]).sort()).toEqual([['T-1', 'completed'], ['T-2', 'completed']]);
    expect(polls).toBe(5);
  });

  test('returnWhen all does not re-read the tasks on polls without news', async () => {
    let reads = 0;
    const realGet = store.get.bind(store);
    store.get = (...a) => { reads++; return realGet(...a); };
    const r = await call('task_wait', { returnWhen: 'all', timeoutSeconds: 10 });
    expect(r.timedOut).toBe(true);
    // 10 polls: 2 reads up front (watched list + first pass), 2 for the timeout result and pending.
    expect(reads).toBeLessThanOrEqual(8);
  });

  test('returnWhen all with nothing open returns at once', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'failed', message: 'x' });
    as('web');
    await call('task_update', { taskId: 'T-2', state: 'rejected', message: 'x' });
    as('orchestrator');
    const r = await call('task_wait', { returnWhen: 'all', timeoutSeconds: 30 });
    expect(r.changed).toEqual([]);
    expect(clock).toBe(0);
  });

  test('returns early with attention when an assignee of a watched task needs someone', async () => {
    const w = await call('task_wait', { timeoutSeconds: 0 });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'api', sessionId: API, kind: 'approval', state: 'approval', reason: 'Allow git push?', confidence: 'confirmed' });
    const r = await call('task_wait', { cursor: w.cursor, timeoutSeconds: 30 });
    expect(r.timedOut).toBeUndefined();
    expect(r.changed).toEqual([]);
    expect(r.attention).toEqual([{ label: 'api', kind: 'approval', reason: 'Allow git push?', tasks: ['T-1'] }]);
    expect(clock).toBe(0);
  });

  test('attention for a worker with no open task of the caller is ignored', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as('orchestrator');
    const w = await call('task_wait', { timeoutSeconds: 0 });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'api', sessionId: API, kind: 'stopped', state: 'idle', confidence: 'confirmed' });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'logs', sessionId: SHELL, kind: 'stopped', state: 'idle', confidence: 'confirmed' });
    expect((await call('task_wait', { cursor: w.cursor, timeoutSeconds: 2 })).timedOut).toBe(true);
    as('web');
    const [peer] = await call('task_send', { to: 'api', message: 'ask' });
    as('web');
    const ww = await call('task_wait', { timeoutSeconds: 0 });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'api', sessionId: API, kind: 'stalled', state: 'idle', reason: peer.taskId, confidence: 'confirmed' });
    expect((await call('task_wait', { cursor: ww.cursor, timeoutSeconds: 2 })).attention[0]).toMatchObject({ label: 'api', kind: 'stalled', tasks: [peer.taskId] });
  });

  test('unread attention names the tasks the worker did not read, even a finished one it sent', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as('web');
    const [mine] = await call('task_send', { to: 'api', message: 'ask' });
    as('api');
    await call('task_update', { taskId: mine.taskId, state: 'completed', message: 'answered' });
    as('orchestrator');
    const w = await call('task_wait', { timeoutSeconds: 0 });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'web', sessionId: WEB, kind: 'unread', state: 'idle', reason: mine.taskId, taskIds: [mine.taskId], confidence: 'confirmed' });
    expect((await call('task_wait', { cursor: w.cursor, timeoutSeconds: 2 })).attention).toEqual([{ label: 'web', kind: 'unread', reason: mine.taskId, tasks: [mine.taskId] }]);
  });

  test('shows the stalled flag the monitor set', async () => {
    const w = await call('task_wait', { timeoutSeconds: 0 });
    store.update('team', 'T-1', { by: 'system', stalled: true, stallNudged: true });
    const r = await call('task_wait', { cursor: w.cursor, timeoutSeconds: 0 });
    expect(r.changed).toMatchObject([{ id: 'T-1', state: 'submitted', stalled: true }]);
  });

  test('rejects a bad cursor or returnWhen', async () => {
    expect(await errorOf(call('task_wait', { cursor: 'junk' }))).toMatch(/Invalid cursor/);
    expect(await errorOf(call('task_wait', { returnWhen: 'some' }))).toMatch(/returnWhen/);
  });

  test('a cursor from before the log was trimmed is flagged', async () => {
    const small = new EventLog(home, { max: 3, keep: 2 });
    service = new TaskService({ store, projects, events: small, now: () => clock, sleep: async ms => { clock += ms; } });
    const cursor = (await call('task_wait', { timeoutSeconds: 0 })).cursor;
    for (let i = 0; i < 5; i++) small.append('team', 'worker.attention', { label: 'api' });
    const r = await call('task_wait', { cursor, timeoutSeconds: 0 });
    expect(r.truncated).toBe(true);
  });
});


describe('task_list', () => {
  const ids = (r: Result) => r.tasks.map((t: Result) => t.id);

  /** T-1 orchestrator→api (working), T-2 orchestrator→web, T-3 api→web, T-4 web→orchestrator (completed); updated in that order. */
  beforeEach(async () => {
    await call('task_send', { to: 'api', message: 'one', contextId: 'c1' });
    await call('task_send', { to: 'web', message: 'two', contextId: 'c2' });
    as('api');
    await call('task_send', { to: 'web', message: 'three', contextId: 'c1' });
    await call('task_update', { taskId: 'T-1', state: 'working', message: 'on it' });
    as('web');
    await call('task_send', { to: 'orchestrator', message: 'four' });
    await call('task_update', { taskId: 'T-2', state: 'working' });
    as('orchestrator');
    await call('task_update', { taskId: 'T-4', state: 'completed', message: 'done', artifacts: [{ name: 'note', text: 'hi' }] });
  });

  const touch = (taskId: string, mtimeSeconds: number) => {
    const file = join(home, 'projects', 'team', 'tasks', `${taskId}.json`);
    utimesSync(file, mtimeSeconds, mtimeSeconds);
  };
  const order = (...taskIds: string[]) => taskIds.forEach((id, i) => touch(id, 1_700_000_000 + i * 10));

  test('lists the whole project for the orchestrator, newest update first, with the A2A result fields', async () => {
    order('T-3', 'T-1', 'T-4', 'T-2');
    const r = await call('task_list');
    expect(ids(r)).toEqual(['T-2', 'T-4', 'T-1', 'T-3']);
    expect(r).toMatchObject({ nextPageToken: '', pageSize: 50, totalSize: 4 });
    expect(r.tasks[0]).toMatchObject({ id: 'T-2', from: 'orchestrator', to: 'web', state: 'working', contextId: 'c2' });
    expect(typeof r.tasks[0].updatedAt).toBe('string');
  });

  test('an empty project gives an empty page with nextPageToken ""', async () => {
    projects.create({ name: 'Empty', orchestratorSessionId: ORCH });
    const r = await call('task_list', { projectId: 'empty' });
    expect(r).toEqual({ tasks: [], nextPageToken: '', pageSize: 50, totalSize: 0 });
  });

  test('other members see only tasks they sent or were assigned', async () => {
    as('api');
    expect(ids(await call('task_list')).sort()).toEqual(['T-1', 'T-3']);
    as('web');
    expect(ids(await call('task_list')).sort()).toEqual(['T-2', 'T-3', 'T-4']);
    expect((await call('task_list')).totalSize).toBe(3);
    projects.addMember('team', { sessionId: 'LONE', label: 'lone', kind: 'agent' });
    as('lone');
    expect(await call('task_list')).toMatchObject({ tasks: [], totalSize: 0, nextPageToken: '' });
  });

  test('filters narrow what a member may see, never widen it', async () => {
    as('api');
    expect(ids(await call('task_list', { to: 'orchestrator' }))).toEqual([]);
    expect(ids(await call('task_list', { contextId: 'c2' }))).toEqual([]);
    expect(ids(await call('task_list', { contextId: 'c1' })).sort()).toEqual(['T-1', 'T-3']);
  });

  test('filters by contextId, state, from, to and statusTimestampAfter, and combines them', async () => {
    expect(ids(await call('task_list', { contextId: 'c1' })).sort()).toEqual(['T-1', 'T-3']);
    expect(ids(await call('task_list', { state: 'working' })).sort()).toEqual(['T-1', 'T-2']);
    expect(ids(await call('task_list', { state: 'submitted' }))).toEqual(['T-3']);
    expect(ids(await call('task_list', { from: 'orchestrator' })).sort()).toEqual(['T-1', 'T-2']);
    expect(ids(await call('task_list', { to: 'web' })).sort()).toEqual(['T-2', 'T-3']);
    expect(ids(await call('task_list', { from: 'orchestrator', to: 'web', state: 'working' }))).toEqual(['T-2']);
    expect(ids(await call('task_list', { statusTimestampAfter: '2000-01-01T00:00:00Z' }))).toHaveLength(4);
    expect(ids(await call('task_list', { statusTimestampAfter: '2999-01-01T00:00:00Z' }))).toEqual([]);
    const stamp = stored('T-2').status.timestamp;
    expect(ids(await call('task_list', { statusTimestampAfter: stamp }))).toContain('T-2');
    expect((await call('task_list', { state: 'working' })).totalSize).toBe(2);
  });

  test('rejects bad arguments', async () => {
    expect(await errorOf(call('task_list', { state: 'TASK_STATE_WORKING' }))).toMatch(/state must be one of/);
    expect(await errorOf(call('task_list', { statusTimestampAfter: 'yesterday' }))).toMatch(/statusTimestampAfter/);
    for (const pageSize of [0, 101, 1.5, 'x']) expect(await errorOf(call('task_list', { pageSize }))).toMatch(/pageSize/);
    expect(await errorOf(call('task_list', { historyLength: -1 }))).toMatch(/historyLength/);
    expect(await errorOf(call('task_list', { includeArtifacts: 'yes' }))).toMatch(/includeArtifacts/);
    expect(await errorOf(call('task_list', { pageToken: 'garbage' }))).toMatch(/Invalid pageToken/);
  });

  test('pages with pageSize and nextPageToken, "" on the last page', async () => {
    order('T-1', 'T-2', 'T-3', 'T-4');
    const first = await call('task_list', { pageSize: 3 });
    expect(ids(first)).toEqual(['T-4', 'T-3', 'T-2']);
    expect(first).toMatchObject({ pageSize: 3, totalSize: 4 });
    expect(first.nextPageToken).not.toBe('');
    const second = await call('task_list', { pageSize: 3, pageToken: first.nextPageToken });
    expect(ids(second)).toEqual(['T-1']);
    expect(second).toMatchObject({ nextPageToken: '', pageSize: 3, totalSize: 4 });

    const exact = await call('task_list', { pageSize: 4 });
    expect(exact.nextPageToken).toBe('');
    const ones = [];
    let token;
    do {
      const page = await call('task_list', { pageSize: 1, ...(token ? { pageToken: token } : {}) });
      ones.push(...ids(page));
      token = page.nextPageToken;
    } while (token);
    expect(ones).toEqual(['T-4', 'T-3', 'T-2', 'T-1']);
  });

  test('a page token still works after a new task or update shifts the list', async () => {
    order('T-1', 'T-2', 'T-3', 'T-4');
    const first = await call('task_list', { pageSize: 2 });
    expect(ids(first)).toEqual(['T-4', 'T-3']);
    await call('task_send', { to: 'api', message: 'five' });
    const second = await call('task_list', { pageSize: 2, pageToken: first.nextPageToken });
    expect(ids(second)).toEqual(['T-2', 'T-1']);
  });

  test('uses the filters of each call, so a token applies to the same filtered list', async () => {
    order('T-1', 'T-2', 'T-3', 'T-4');
    const first = await call('task_list', { contextId: 'c1', pageSize: 1 });
    expect(ids(first)).toEqual(['T-3']);
    expect(ids(await call('task_list', { contextId: 'c1', pageSize: 1, pageToken: first.nextPageToken }))).toEqual(['T-1']);
  });

  test('leaves artifacts out entirely unless includeArtifacts is true', async () => {
    as('api');
    await call('task_update', { taskId: 'T-1', message: 'x', artifacts: [{ name: 'branch', text: 'feat/x' }] });
    as('orchestrator');
    const without = await call('task_list', { to: 'api' });
    expect('artifacts' in without.tasks[0]).toBe(false);
    expect(await call('task_list', { to: 'api', includeArtifacts: false })).toEqual(without);
    const withIt = await call('task_list', { to: 'api', includeArtifacts: true });
    expect(withIt.tasks[0].artifacts).toMatchObject([{ name: 'branch', text: 'feat/x' }]);
    const noArtifacts = await call('task_list', { to: 'web', includeArtifacts: true });
    expect(noArtifacts.tasks.every((t: Result) => Array.isArray(t.artifacts))).toBe(true);
  });

  test('historyLength limits the messages of each task, 0 for none, default all', async () => {
    const byId = async (args: Args) => Object.fromEntries((await call('task_list', args)).tasks.map((t: Result) => [t.id, t.history.map((m: Result) => m.text)]));
    expect((await byId({ to: 'api' }))['T-1']).toEqual(['one', 'on it']);
    expect((await byId({ to: 'api', historyLength: 1 }))['T-1']).toEqual(['on it']);
    expect((await byId({ to: 'api', historyLength: 0 }))['T-1']).toEqual([]);
    expect((await byId({ to: 'api', historyLength: 10 }))['T-1']).toEqual(['one', 'on it']);
  });
});

describe('remote members', () => {
  let calls: Array<[string, unknown]>;
  let reply: { send: (body: Result) => unknown; reply: (body: Result) => unknown; cancel: (body: Result) => unknown };
  let gateway: RemoteGateway;
  const card = { name: 'Remote Researcher', description: 'Looks things up', supportedInterfaces: [{ url: 'http://127.0.0.1:1/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }], version: '1.0.0', capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [{ id: 'r', name: 'R', description: 'R', tags: ['r'] }] };

  beforeEach(() => {
    projects.addRemoteMember('team', { label: 'helper', role: 'Researcher', cardUrl: 'http://remote.example/helper/.well-known/agent-card.json', card });
    calls = [];
    reply = {
      send: (body: Result) => {
        const task = store.create('team', { from: body.from, to: body.to, message: body.message, idPrefix: 'R', contextId: body.contextId, remote: { label: body.to, taskId: 'rt-1', cardUrl: 'http://x' } });
        return { taskId: task.id, remoteTaskId: 'rt-1' };
      },
      reply: () => undefined,
      cancel: () => undefined,
    };
    // A test double: only send, reply and cancel are used here.
    gateway = {
      send: async (body: Result) => { calls.push(['send', body]); return reply.send(body); },
      reply: async (body: Result) => { calls.push(['reply', body]); return reply.reply(body); },
      cancel: async (body: Result) => { calls.push(['cancel', body]); return reply.cancel(body); },
    } as unknown as RemoteGateway;
    service = new TaskService({ store, projects, events: log, gateway });
  });

  test('task_send goes to the gateway, creates R-1 and has no mail', async () => {
    const result = await call('task_send', { to: 'helper', message: 'Find the capital of France' });
    expect(result).toEqual([{ taskId: 'R-1', to: 'helper', nudged: false }]);
    expect(calls).toEqual([['send', { projectId: 'team', from: 'orchestrator', to: 'helper', message: 'Find the capital of France', contextId: CONTEXT }]]);
    expect(unread('helper')).toEqual([]);
  });

  test('task_send to a pane and a remote member in one call', async () => {
    const result = await call('task_send', { to: ['api', 'helper'], message: 'both' });
    expect(result.map((r: Result) => [r.to, r.taskId])).toEqual([['api', 'T-1'], ['helper', 'R-1']]);
    expect(unread('api')).toEqual(['T-1']);
    expect(unread('helper')).toEqual([]);
  });

  test("an error from the gateway is that recipient's error", async () => {
    reply.send = () => { throw new Error('VersionNotSupportedError: nope'); };
    expect(await call('task_send', { to: 'helper', message: 'x' })).toEqual([{ to: 'helper', nudged: false, error: 'VersionNotSupportedError: nope' }]);
    expect(store.list('team')).toEqual([]);
  });

  test('refused without a gateway, and for a remote with no card URL', async () => {
    const bare = new TaskService({ store, projects, events: log });
    expect((await bare.sendMany(bare.caller('team', 'orchestrator'), { to: 'helper', message: 'x' }))[0].error).toMatch(/no remote gateway/);
    projects.addMember('team', { sessionId: 'remote:caller', label: 'caller', kind: 'remote' });
    expect((await call('task_send', { to: 'caller', message: 'x' }))[0].error).toMatch(/without a card URL/);
    expect(calls).toEqual([]);
  });

  test('task_reply and task_cancel on an R-* task go to the gateway and report the stored state', async () => {
    await call('task_send', { to: 'helper', message: 'x' });
    store.update('team', 'R-1', { by: 'helper', state: 'TASK_STATE_INPUT_REQUIRED', message: 'Which?' });
    calls.length = 0;
    reply.reply = (body) => { store.update('team', body.taskId, { by: body.from, message: body.message, state: 'TASK_STATE_WORKING' }); };
    expect(await call('task_reply', { taskId: 'R-1', message: 'France' })).toEqual({ taskId: 'R-1', state: 'working', nudged: false });
    expect(calls).toEqual([['reply', { projectId: 'team', from: 'orchestrator', taskId: 'R-1', message: 'France' }]]);

    calls.length = 0;
    reply.cancel = (body) => { store.update('team', body.taskId, { by: body.from, state: 'TASK_STATE_CANCELED', message: body.reason }); };
    expect(await call('task_cancel', { taskId: 'R-1', reason: 'not needed' })).toEqual({ taskId: 'R-1', state: 'canceled', nudged: false });
    expect(calls).toEqual([['cancel', { projectId: 'team', from: 'orchestrator', taskId: 'R-1', reason: 'not needed' }]]);
    expect(unread('helper')).toEqual([]);
  });

  test('the local rules still apply before anything goes out', async () => {
    await call('task_send', { to: 'helper', message: 'x' });
    store.update('team', 'R-1', { by: 'helper', state: 'TASK_STATE_COMPLETED', message: 'done' });
    calls.length = 0;
    expect(await errorOf(call('task_reply', { taskId: 'R-1', message: 'more' }))).toMatch(/already completed/);
    expect(await errorOf(call('task_cancel', { taskId: 'R-1' }))).toMatch(/TaskNotCancelableError/);
    as('api');
    expect(await errorOf(call('task_cancel', { taskId: 'R-1' }))).toMatch(/Not allowed/);
    expect(calls).toEqual([]);
  });

  test('task_get, task_list and task_wait work on R-* tasks', async () => {
    await call('task_send', { to: 'helper', message: 'Find it' });
    const cursor = (await call('task_wait', { timeoutSeconds: 0 })).cursor;
    store.update('team', 'R-1', { by: 'helper', state: 'TASK_STATE_COMPLETED', message: 'Paris', artifacts: [{ name: 'answer', parts: [{ text: 'Paris' }] }] });
    const waited = await call('task_wait', { cursor, timeoutSeconds: 0 });
    expect(waited.changed).toEqual([expect.objectContaining({ id: 'R-1', to: 'helper', state: 'completed', lastMessage: 'Paris' })]);
    const got = await call('task_get', { taskId: 'R-1' });
    expect(got).toMatchObject({ id: 'R-1', from: 'orchestrator', to: 'helper', state: 'completed' });
    expect(got.history.map((h: Result) => [h.from, h.text])).toEqual([['orchestrator', 'Find it'], ['helper', 'Paris']]);
    expect((await call('task_list', { to: 'helper' })).tasks.map((t: Result) => t.id)).toEqual(['R-1']);
  });

  test('a stalled remote task shows in task_wait attention', async () => {
    await call('task_send', { to: 'helper', message: 'Find it' });
    const cursor = (await call('task_wait', { timeoutSeconds: 0 })).cursor;
    store.update('team', 'R-1', { by: 'system', stalled: true });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'helper', sessionId: 'remote:helper', kind: 'stalled', state: 'remote', reason: 'R-1', confidence: 'confirmed' });
    const waited = await call('task_wait', { cursor, timeoutSeconds: 0 });
    expect(waited.attention).toEqual([{ label: 'helper', kind: 'stalled', reason: 'R-1', tasks: ['R-1'] }]);
  });
});

describe('cancelling a wait', () => {
  test('an aborted signal ends a wait that would otherwise run to its timeout', async () => {
    const ac = new AbortController();
    service = new TaskService({ store, projects, events: log, now: () => clock, sleep: async ms => { clock += ms; ac.abort(); } });
    await expect(service.wait(service.caller('team', 'orchestrator'), { timeoutSeconds: 30 }, ac.signal)).rejects.toThrow(/cancelled/);
    expect(clock).toBeLessThan(5000);
  });
});

describe('task_send between workers', () => {
  const REFUSED = 'Send it to the orchestrator; it decides who does it.';
  const members = ['coder-1', 'coder-2', 'reviewer', 'designer', 'scribe'];

  /** A project with the members seated, and a charter when `charter` is true. */
  const seat = (id: string, charter: boolean) => {
    const text = `---\nformat: 1\nname: t\napproval: everywhere\n---\n## coder x2\nrole: Codes\n\n## reviewer\nrole: Reviews\nchecks: coder-1\n\n## designer\nrole: Designs\ntalks-to: coder-2\n\n## scribe\nrole: Writes\n`;
    projects.create({ name: id, orchestratorSessionId: `${id}-ORCH`, ...(charter ? { charter: buildCharter(parseTemplate(text).template!) } : {}) });
    for (const label of members) projects.addMember(id, { sessionId: `${id}-${label}`, label, kind: 'agent' });
  };
  const send = async (id: string, from: string, to: string) => {
    as(from);
    const [r] = await run(service, 'task_send', { projectId: id, to, message: 'x' });
    return r;
  };

  beforeEach(() => { seat('crew', true); });

  test('a worker may send to the orchestrator', async () => {
    expect(await send('crew', 'scribe', 'orchestrator')).toMatchObject({ taskId: 'T-1', delivered: 'events' });
  });

  test('a reviewer and the members it checks may send to each other, in both directions', async () => {
    expect(await send('crew', 'reviewer', 'coder-1')).toHaveProperty('taskId');
    expect(await send('crew', 'coder-1', 'reviewer')).toHaveProperty('taskId');
  });

  test('a reviewer may not send to a member it does not check', async () => {
    expect(await send('crew', 'reviewer', 'coder-2')).toMatchObject({ error: REFUSED });
    expect(await send('crew', 'coder-2', 'reviewer')).toMatchObject({ error: REFUSED });
  });

  test('a talks-to pair may send to each other, in both directions', async () => {
    expect(await send('crew', 'designer', 'coder-2')).toHaveProperty('taskId');
    expect(await send('crew', 'coder-2', 'designer')).toHaveProperty('taskId');
  });

  test('any other worker-to-worker send is refused, with the exact message, and creates no task', async () => {
    for (const [from, to] of [['coder-1', 'coder-2'], ['scribe', 'coder-1'], ['coder-1', 'scribe'], ['designer', 'scribe'], ['designer', 'coder-1']]) {
      expect(await send('crew', from, to)).toMatchObject({ to, error: REFUSED });
    }
    expect(store.list('crew')).toEqual([]);
  });

  test('a refused recipient does not stop the others in the same call', async () => {
    as('coder-1');
    const results = await run(service, 'task_send', { projectId: 'crew', to: ['reviewer', 'scribe'], message: 'x' });
    expect(results[0]).toHaveProperty('taskId');
    expect(results[1]).toMatchObject({ to: 'scribe', error: REFUSED });
  });

  test('replying to and updating a task someone sent you is always allowed', async () => {
    const [sent] = await run(service, 'task_send', { projectId: 'crew', to: 'scribe', message: 'do it' }); // as orchestrator
    as('scribe');
    await run(service, 'task_update', { projectId: 'crew', taskId: sent.taskId, state: 'input-required', message: 'which one?' });
    as('orchestrator');
    await run(service, 'task_reply', { projectId: 'crew', taskId: sent.taskId, message: 'this one' });
    as('scribe');
    const done = await run(service, 'task_update', { projectId: 'crew', taskId: sent.taskId, state: 'completed', message: 'done' });
    expect(done).toMatchObject({ state: 'completed' });
  });

  test('the orchestrator may send to anyone', async () => {
    for (const to of members) expect(await send('crew', 'orchestrator', to)).toHaveProperty('taskId');
  });

  test('a worker seated but not in the charter has only the orchestrator', async () => {
    projects.addMember('crew', { sessionId: 'crew-extra', label: 'extra', kind: 'agent' });
    expect(await send('crew', 'extra', 'coder-1')).toMatchObject({ error: REFUSED });
    expect(await send('crew', 'extra', 'orchestrator')).toHaveProperty('taskId');
  });

  test('a charter project with no orchestrator session has no one to route through: workers may send to each other', async () => {
    projects.create({ name: 'Headless', charter: buildCharter(parseTemplate('---\nformat: 1\nname: t\napproval: everywhere\n---\n## a\nrole: A\n\n## b\nrole: B\n').template!) });
    projects.addMember('headless', { sessionId: 'h-a', label: 'a', kind: 'agent' });
    projects.addMember('headless', { sessionId: 'h-b', label: 'b', kind: 'agent' });
    expect(await send('headless', 'a', 'b')).toHaveProperty('taskId');
  });

  test('a project without a charter has no links to check: any pair may send, as in a game or a debate', async () => {
    seat('game', false);
    expect(await send('game', 'coder-1', 'coder-2')).toHaveProperty('taskId');
    expect(await send('game', 'scribe', 'reviewer')).toHaveProperty('taskId');
  });

  test('a remote sender is not restricted, and a worker reaches a remote member only when linked', async () => {
    const card = { name: 'R', description: 'R', supportedInterfaces: [{ url: 'http://127.0.0.1:1/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }], version: '1.0.0', capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [{ id: 'r', name: 'R', description: 'R', tags: ['r'] }] };
    projects.addRemoteMember('crew', { label: 'helper', role: 'Researcher', cardUrl: 'http://remote.example/helper/.well-known/agent-card.json', card });
    expect(await send('crew', 'scribe', 'helper')).toMatchObject({ to: 'helper', error: REFUSED });
    expect(await send('crew', 'helper', 'coder-1')).not.toHaveProperty('error');
  });
});
