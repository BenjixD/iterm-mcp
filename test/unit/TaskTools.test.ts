// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import ProjectStore from '../../src/ProjectStore.js';
import EventLog, { decodeCursor } from '../../src/EventLog.js';
import { summarize } from '../../src/TaskStore.js';
import TaskTools, { TASK_TOOL_NAMES, isTaskTool, listedTaskTools, toArtifactInput } from '../../src/TaskTools.js';
import { ITERM_META, TERMINAL_STATES } from '../../src/A2ATypes.js';

/** In-memory TaskStore with the real contract: same ids, roles, events and terminal rule. */
class FakeTaskStore {
  tasks = new Map();
  n = 0;
  constructor(log) { this.log = log; }
  parts(content) { return typeof content === 'string' ? [{ text: content }] : content; }
  emit(projectId, task, by, message, artifacts) {
    const m = task.metadata[ITERM_META];
    this.log.append(projectId, 'task.updated', {
      projectId, taskId: task.id, contextId: task.contextId, status: { state: task.status.state, timestamp: task.status.timestamp },
      from: m.from, to: m.to, by, ...(message ? { summary: message } : {}), ...(artifacts?.length ? { artifacts: artifacts.map(a => ({ artifactId: a.artifactId, name: a.name })) } : {}),
    });
  }
  create(projectId, input) {
    const id = `T-${++this.n}`;
    const message = { messageId: randomUUID(), taskId: id, role: 'ROLE_USER', parts: this.parts(input.message), metadata: { [ITERM_META]: { from: input.from } } };
    const task = {
      id, contextId: input.contextId ?? randomUUID(),
      status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
      history: [message], artifacts: [],
      metadata: { [ITERM_META]: { projectId, from: input.from, to: input.to, ...(input.toSessionId ? { toSessionId: input.toSessionId } : {}), createdAt: new Date().toISOString() } },
    };
    this.tasks.set(`${projectId}/${id}`, task);
    this.emit(projectId, task, input.from);
    return structuredClone(task);
  }
  get(projectId, id) { const t = this.tasks.get(`${projectId}/${id}`); return t && structuredClone(t); }
  list(projectId, filter = {}) {
    return [...this.tasks.entries()].filter(([k]) => k.startsWith(`${projectId}/`)).map(([, t]) => structuredClone(t)).reverse()
      .filter(t => !filter.states || filter.states.includes(t.status.state));
  }
  update(projectId, id, input) {
    const task = this.tasks.get(`${projectId}/${id}`);
    if (!task) throw new Error(`TaskNotFoundError: ${id}`);
    if (TERMINAL_STATES.includes(task.status.state)) throw new Error(`UnsupportedOperationError: ${id} is terminal`);
    const meta = task.metadata[ITERM_META];
    let message;
    if (input.message !== undefined) {
      message = { messageId: randomUUID(), taskId: id, role: input.by === meta.to ? 'ROLE_AGENT' : 'ROLE_USER', parts: this.parts(input.message), metadata: { [ITERM_META]: { from: input.by } } };
      task.history.push(message);
    }
    if (input.state) task.status = { state: input.state, timestamp: new Date().toISOString(), ...(message ? { message } : {}) };
    const added = (input.artifacts ?? []).map(a => ({ artifactId: randomUUID(), ...a }));
    task.artifacts.push(...added);
    delete meta.stalled;
    this.emit(projectId, task, input.by, input.message && this.parts(input.message)[0].text, added);
    return structuredClone(task);
  }
}

let home, projects, log, store, tools, sent, pane, sendOutcome, clock;

const ORCH = 'ORCH-PANE';
const API = 'API-PANE';
const WEB = 'WEB-PANE';
const SHELL = 'SHELL-PANE';

const as = (p) => { pane = p; };
const call = (name, args = {}) => tools.call(name, args);
const errorOf = async (promise) => { try { await promise; } catch (e) { return e.message; } throw new Error('expected an error'); };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-tt-'));
  projects = new ProjectStore(home);
  log = new EventLog(home);
  store = new FakeTaskStore(log);
  projects.create({ name: 'Team', orchestratorSessionId: ORCH });
  projects.addSession('team', { sessionId: API, label: 'api', kind: 'agent' });
  projects.addSession('team', { sessionId: WEB, label: 'web', kind: 'agent' });
  projects.addSession('team', { sessionId: SHELL, label: 'logs', kind: 'shell' });
  sent = [];
  sendOutcome = () => ({ ok: true });
  clock = 0;
  as(ORCH);
  tools = new TaskTools({
    store, projects, events: log,
    self: () => pane,
    send: async (messages) => messages.map(m => { sent.push(m); return { sessionId: m.sessionId, ...sendOutcome(m) }; }),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('the flag', () => {
  test('lists the tools only when ITERM_MCP_A2A=1', () => {
    expect(listedTaskTools({})).toEqual([]);
    expect(listedTaskTools({ ITERM_MCP_A2A: '0' })).toEqual([]);
    expect(listedTaskTools({ ITERM_MCP_A2A: '1' })).toEqual(TASK_TOOL_NAMES);
    expect(TASK_TOOL_NAMES.every(isTaskTool)).toBe(true);
    expect(isTaskTool('send_to_sessions')).toBe(false);
  });
});

describe('caller identity', () => {
  test('is the label of the caller pane, and a label in the arguments is ignored', async () => {
    as(API);
    const [r] = await call('task_send', { to: 'orchestrator', message: 'hi', from: 'orchestrator', label: 'web' });
    expect(store.get('team', r.taskId).metadata[ITERM_META].from).toBe('api');
    as(ORCH);
    const [r2] = await call('task_send', { to: 'api', message: 'hi' });
    expect(store.get('team', r2.taskId).metadata[ITERM_META].from).toBe('orchestrator');
  });

  test('a pane that is in no project cannot use the tools', async () => {
    as('STRANGER');
    expect(await errorOf(call('task_wait', { timeoutSeconds: 0 }))).toMatch(/not a member of any project/);
    as(undefined);
    expect(await errorOf(call('task_get', { taskId: 'T-1' }))).toMatch(/Can't tell which pane/);
  });

  test('projectId is inferred, and needed when the caller is in several projects', async () => {
    projects.create({ name: 'Other', orchestratorSessionId: ORCH });
    expect(await errorOf(call('task_send', { to: 'api', message: 'x' }))).toMatch(/several projects \(team, other\); pass projectId/);
    const [r] = await call('task_send', { to: 'api', message: 'x', projectId: 'team' });
    expect(r.taskId).toBe('T-1');
    expect(await errorOf(call('task_send', { to: 'api', message: 'x', projectId: 'other' }))).not.toBe('');
    as(API);
    expect(await errorOf(call('task_get', { taskId: 'T-1', projectId: 'other' }))).toMatch(/not a member of project other/);
  });
});

describe('task_send', () => {
  test('creates a submitted task and nudges the assignee with the design text, marked with the sender', async () => {
    const [r] = await call('task_send', { to: 'api', message: 'Add retry to the billing client\nwith backoff' });
    expect(r).toEqual({ taskId: 'T-1', to: 'api', nudged: true });
    expect(store.get('team', 'T-1').status.state).toBe('TASK_STATE_SUBMITTED');
    expect(sent).toEqual([{ sessionId: API, text: '[from orchestrator] T-1: Add retry to the billing client (task_get "T-1" for the full task)' }]);
    expect(store.get('team', 'T-1').metadata[ITERM_META].toSessionId).toBe(API);
  });

  test('cuts the summary to 120 characters', async () => {
    await call('task_send', { to: 'api', message: 'x'.repeat(300) });
    expect(sent[0].text).toBe(`[from orchestrator] T-1: ${summarize('x'.repeat(300))} (task_get "T-1" for the full task)`);
    expect(sent[0].text.length).toBeLessThan(220);
  });

  test('one task per recipient; never nudges the orchestrator', async () => {
    as(API);
    const out = await call('task_send', { to: ['orchestrator', 'web', 'web'], message: 'need a hand' });
    expect(out).toEqual([
      { taskId: 'T-1', to: 'orchestrator', nudged: false },
      { taskId: 'T-2', to: 'web', nudged: true },
    ]);
    expect(sent.map(m => m.sessionId)).toEqual([WEB]);
    expect(sent[0].text).toBe('[from api] T-2: need a hand (task_get "T-2" for the full task)');
    expect(store.get('team', 'T-1').metadata[ITERM_META].toSessionId).toBeUndefined();
  });

  test('refuses yourself, non-members and shell panes, per recipient', async () => {
    as(API);
    const out = await call('task_send', { to: ['api', 'ghost', 'logs', 'web'], message: 'x' });
    expect(out.map(r => [r.to, r.taskId, Boolean(r.error)])).toEqual([['api', undefined, true], ['ghost', undefined, true], ['logs', undefined, true], ['web', 'T-1', false]]);
    expect(out[0].error).toMatch(/yourself/);
    expect(out[1].error).toMatch(/not a member/);
    expect(out[2].error).toMatch(/shell/);
    expect(sent).toHaveLength(1);
  });

  test('keeps the task and reports when the nudge fails', async () => {
    sendOutcome = () => ({ ok: false, error: 'pane gone' });
    const [r] = await call('task_send', { to: 'api', message: 'x' });
    expect(r).toMatchObject({ taskId: 'T-1', nudged: false });
    expect(r.error).toMatch(/pane gone/);
    expect(store.get('team', 'T-1')).toBeDefined();
  });

  test('requires a message and recipients', async () => {
    expect(await errorOf(call('task_send', { to: 'api' }))).toMatch(/message is required/);
    expect(await errorOf(call('task_send', { message: 'x' }))).toMatch(/to is required/);
  });

  test('never types into the orchestrator even if a member shares its pane', async () => {
    projects.addSession('team', { sessionId: ORCH, label: 'dup', kind: 'agent' });
    as(API);
    const [r] = await call('task_send', { to: 'dup', message: 'x' });
    expect(r.nudged).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('task_get', () => {
  beforeEach(async () => {
    await call('task_send', { to: 'api', message: 'first' });
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'working', message: 'on it' });
    await call('task_update', { taskId: 'T-1', state: 'input-required', message: 'which one?' });
    sent.length = 0;
  });

  test('shows short state, history and artifacts to sender, assignee and orchestrator', async () => {
    for (const p of [ORCH, API]) {
      as(p);
      const t = await call('task_get', { taskId: 'T-1' });
      expect(t).toMatchObject({ id: 'T-1', from: 'orchestrator', to: 'api', state: 'input-required' });
      expect(t.history.map(m => [m.from, m.text])).toEqual([['orchestrator', 'first'], ['api', 'on it'], ['api', 'which one?']]);
    }
  });

  test('historyLength limits to the latest messages', async () => {
    expect((await call('task_get', { taskId: 'T-1', historyLength: 1 })).history.map(m => m.text)).toEqual(['which one?']);
    expect((await call('task_get', { taskId: 'T-1', historyLength: 0 })).history).toEqual([]);
    expect(await errorOf(call('task_get', { taskId: 'T-1', historyLength: -1 }))).toMatch(/historyLength/);
  });

  test('is denied to a third member, and an unknown task is TaskNotFoundError', async () => {
    as(WEB);
    expect(await errorOf(call('task_get', { taskId: 'T-1' }))).toMatch(/Not allowed/);
    expect(await errorOf(call('task_get', { taskId: 'T-9' }))).toMatch(/TaskNotFoundError/);
  });

  test('the sender, when a worker, can read it too', async () => {
    as(WEB);
    const [r] = await call('task_send', { to: 'api', message: 'peer ask' });
    as(WEB);
    expect((await call('task_get', { taskId: r.taskId })).from).toBe('web');
  });
});

describe('task_update', () => {
  beforeEach(async () => {
    await call('task_send', { to: 'api', message: 'build it' });
    sent.length = 0;
    as(API);
  });

  test('only the assignee may update, not the sender or the orchestrator', async () => {
    as(ORCH);
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'working' }))).toMatch(/only the assignee \(api\)/);
    as(WEB);
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'working' }))).toMatch(/only the assignee/);
  });

  test('working changes state without a nudge', async () => {
    const r = await call('task_update', { taskId: 'T-1', state: 'working' });
    expect(r).toEqual({ taskId: 'T-1', state: 'working', nudged: false });
    expect(sent).toEqual([]);
  });

  test.each(['input-required', 'auth-required', 'completed', 'failed', 'rejected'])('%s needs a message', async (state) => {
    expect(await errorOf(call('task_update', { taskId: 'T-1', state }))).toMatch(/needs a message/);
  });

  test('rejects an unknown or non-assignable state and an empty update', async () => {
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'canceled', message: 'x' }))).toMatch(/state must be one of/);
    expect(await errorOf(call('task_update', { taskId: 'T-1', state: 'submitted' }))).toMatch(/state must be one of/);
    expect(await errorOf(call('task_update', { taskId: 'T-1' }))).toMatch(/Nothing to update/);
  });

  test('a worker sender gets the state nudge; the orchestrator never does', async () => {
    as(WEB);
    const [peer] = await call('task_send', { to: 'api', message: 'peer ask' });
    sent.length = 0;
    as(API);
    const r = await call('task_update', { taskId: peer.taskId, state: 'input-required', message: 'Backoff cap: 30s or 60s?\nsecond line' });
    expect(r).toEqual({ taskId: 'T-2', state: 'input-required', nudged: true });
    expect(sent).toEqual([{ sessionId: WEB, text: '[from api] T-2 input-required: Backoff cap: 30s or 60s?' }]);

    sent.length = 0;
    const r1 = await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done, 14 tests pass' });
    expect(r1).toEqual({ taskId: 'T-1', state: 'completed', nudged: false });
    expect(sent).toEqual([]);
  });

  test.each(['auth-required', 'completed', 'failed', 'rejected'])('%s nudges a worker sender with the state and summary', async (state) => {
    as(WEB);
    const [peer] = await call('task_send', { to: 'api', message: 'peer ask' });
    sent.length = 0;
    as(API);
    await call('task_update', { taskId: peer.taskId, state, message: 'because' });
    expect(sent[0].text).toBe(`[from api] T-2 ${state}: because`);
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
    const { artifacts } = store.get('team', 'T-1');
    expect(artifacts.map(a => [a.name, a.parts])).toEqual([
      ['branch', [{ text: 'feat/retry' }]],
      ['report', [{ url: 'https://ci.example/1' }]],
      ['stats', [{ data: { passed: 14 } }]],
    ]);
    expect(artifacts[1].description).toBe('CI');
    expect((await call('task_get', { taskId: 'T-1' })).artifacts[0]).toMatchObject({ name: 'branch', parts: [{ text: 'feat/retry' }] });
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
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'input-required', message: 'which?' });
    sent.length = 0;
    as(ORCH);
  });

  test('adds the message, puts an input-required task back to working and nudges the assignee', async () => {
    const r = await call('task_reply', { taskId: 'T-1', message: '60s\nplease' });
    expect(r).toEqual({ taskId: 'T-1', state: 'working', nudged: true });
    expect(sent).toEqual([{ sessionId: API, text: '[from orchestrator] T-1 reply: 60s (task_get "T-1" for the full text)' }]);
    expect(store.get('team', 'T-1').history.at(-1).parts[0].text).toBe('60s\nplease');
  });

  test('keeps a working task working', async () => {
    await call('task_reply', { taskId: 'T-1', message: 'a' });
    expect((await call('task_reply', { taskId: 'T-1', message: 'b' })).state).toBe('working');
  });

  test('a worker sender may reply; the assignee and third members may not', async () => {
    as(WEB);
    const [peer] = await call('task_send', { to: 'api', message: 'peer ask' });
    as(API);
    await call('task_update', { taskId: peer.taskId, state: 'input-required', message: 'q' });
    sent.length = 0;
    as(WEB);
    expect((await call('task_reply', { taskId: peer.taskId, message: 'a' })).nudged).toBe(true);
    expect(sent[0].text).toMatch(/^\[from web\] T-2 reply: a /);
    as(API);
    expect(await errorOf(call('task_reply', { taskId: peer.taskId, message: 'x' }))).toMatch(/assignee/);
    as(SHELL);
    expect(await errorOf(call('task_reply', { taskId: peer.taskId, message: 'x' }))).toMatch(/not a member|Can't tell/);
    projects.addSession('team', { sessionId: 'OTHER', label: 'ops', kind: 'agent' });
    as('OTHER');
    expect(await errorOf(call('task_reply', { taskId: peer.taskId, message: 'x' }))).toMatch(/Not allowed/);
  });

  test('fails on a terminal task with UnsupportedOperationError', async () => {
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as(ORCH);
    expect(await errorOf(call('task_reply', { taskId: 'T-1', message: 'more' }))).toMatch(/UnsupportedOperationError/);
  });

  test('never nudges the orchestrator when a worker task to it gets a reply from it', async () => {
    as(API);
    const [r] = await call('task_send', { to: 'orchestrator', message: 'q' });
    sent.length = 0;
    as(ORCH);
    expect(await errorOf(call('task_reply', { taskId: r.taskId, message: 'x' }))).toMatch(/assignee/);
    expect(sent).toEqual([]);
  });
});

describe('task_cancel', () => {
  beforeEach(async () => {
    await call('task_send', { to: 'api', message: 'build it' });
    sent.length = 0;
  });

  test('cancels and nudges the assignee with the reason', async () => {
    const r = await call('task_cancel', { taskId: 'T-1', reason: 'plans changed' });
    expect(r).toEqual({ taskId: 'T-1', state: 'canceled', nudged: true });
    expect(sent).toEqual([{ sessionId: API, text: '[from orchestrator] T-1 canceled: plans changed. Stop work on it.' }]);
  });

  test('says when no reason was given', async () => {
    await call('task_cancel', { taskId: 'T-1' });
    expect(sent[0].text).toBe('[from orchestrator] T-1 canceled: no reason given. Stop work on it.');
  });

  test('only the sender and the orchestrator may cancel; a finished task is TaskNotCancelableError', async () => {
    as(API);
    expect(await errorOf(call('task_cancel', { taskId: 'T-1' }))).toMatch(/Not allowed/);
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as(ORCH);
    expect(await errorOf(call('task_cancel', { taskId: 'T-1' }))).toMatch(/TaskNotCancelableError/);
  });

  test('a worker sender cancels its own task', async () => {
    as(WEB);
    const [r] = await call('task_send', { to: 'api', message: 'peer' });
    sent.length = 0;
    expect((await call('task_cancel', { taskId: r.taskId })).state).toBe('canceled');
    expect(sent[0].text).toMatch(/^\[from web\] T-2 canceled/);
  });
});

describe('task_wait', () => {
  beforeEach(async () => {
    await call('task_send', { to: ['api', 'web'], message: 'go' });
    sent.length = 0;
  });

  test('returns when a watched task changes, with a compact result and a cursor', async () => {
    const first = await call('task_wait', { timeoutSeconds: 0 });
    expect(first.timedOut).toBe(true);
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'all done', artifacts: [{ name: 'branch', text: 'feat/x' }] });
    as(ORCH);
    const r = await call('task_wait', { cursor: first.cursor });
    expect(r.timedOut).toBeUndefined();
    expect(r.changed).toEqual([{ id: 'T-1', from: 'orchestrator', to: 'api', state: 'completed', lastMessage: 'all done', artifacts: [{ name: 'branch', value: 'feat/x' }] }]);
    expect(r.changed[0].history).toBeUndefined();
    expect(decodeCursor(r.cursor).team).toBe(log.lastSeq('team'));
    const again = await call('task_wait', { cursor: r.cursor, timeoutSeconds: 0 });
    expect(again.changed).toEqual([]);
  });

  test('wakes during the wait when a change arrives', async () => {
    let polls = 0;
    tools = new TaskTools({
      store, projects, events: log, self: () => pane, send: async () => [], now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (++polls === 3) { const p = pane; as(WEB); await call('task_update', { taskId: 'T-2', state: 'working' }); as(p); }
      },
    });
    const r = await call('task_wait', { timeoutSeconds: 30 });
    expect(r.changed.map(t => [t.id, t.state])).toEqual([['T-2', 'working']]);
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
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'quick' });
    as(ORCH);
    const r = await call('task_wait', { timeoutSeconds: 0 });
    expect(r.changed.map(t => t.id)).toEqual(['T-1']);
    const after = await call('task_wait', { cursor: r.cursor, timeoutSeconds: 0 });
    expect(after.changed).toEqual([]);
  });

  test('a worker watches what it sent or was assigned, not other tasks', async () => {
    as(API);
    const mine = await call('task_wait', { timeoutSeconds: 0 });
    as(WEB);
    await call('task_update', { taskId: 'T-2', state: 'completed', message: 'web done' });
    as(API);
    expect((await call('task_wait', { cursor: mine.cursor, timeoutSeconds: 0 })).changed).toEqual([]);
    as(ORCH);
    await call('task_reply', { taskId: 'T-1', message: 'psst' });
    as(API);
    expect((await call('task_wait', { cursor: mine.cursor, timeoutSeconds: 0 })).changed.map(t => t.id)).toEqual(['T-1']);
  });

  test('an orchestrator wakes for a new task sent to it', async () => {
    const w = await call('task_wait', { timeoutSeconds: 0 });
    as(WEB);
    await call('task_send', { to: 'orchestrator', message: 'need a decision' });
    as(ORCH);
    const r = await call('task_wait', { cursor: w.cursor, timeoutSeconds: 0 });
    expect(r.changed).toMatchObject([{ id: 'T-3', from: 'web', to: 'orchestrator', state: 'submitted', lastMessage: 'need a decision' }]);
  });

  test('taskIds limits what is watched, and an already finished task returns at once', async () => {
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as(WEB);
    await call('task_update', { taskId: 'T-2', state: 'working' });
    as(ORCH);
    const w = await call('task_wait', { taskIds: ['T-2'], timeoutSeconds: 0, cursor: await call('task_wait', { timeoutSeconds: 0 }).then(x => x.cursor) });
    expect(w.changed).toEqual([]);
    const done = await call('task_wait', { taskIds: ['T-1'], timeoutSeconds: 0 });
    expect(done.changed.map(t => [t.id, t.state])).toEqual([['T-1', 'completed']]);
    expect((await call('task_wait', { taskIds: ['T-1', 'T-2'], timeoutSeconds: 0 })).pending).toEqual(['T-2']);
    expect(await errorOf(call('task_wait', { taskIds: ['T-9'] }))).toMatch(/TaskNotFoundError/);
  });

  test('returnWhen all waits until every watched task is finished or needs input', async () => {
    const w = await call('task_wait', { timeoutSeconds: 0 });
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'a' });
    as(ORCH);
    const partial = await call('task_wait', { returnWhen: 'all', cursor: w.cursor, timeoutSeconds: 3 });
    expect(partial.timedOut).toBe(true);
    expect(partial.pending).toEqual(['T-2']);
    expect(partial.changed.map(t => t.id)).toEqual(['T-1']);
    as(WEB);
    await call('task_update', { taskId: 'T-2', state: 'input-required', message: 'q?' });
    as(ORCH);
    const full = await call('task_wait', { returnWhen: 'all', timeoutSeconds: 3 });
    expect(full.timedOut).toBeUndefined();
    expect(full.changed.map(t => [t.id, t.state])).toEqual([['T-1', 'completed'], ['T-2', 'input-required']]);
  });

  test('returnWhen all with nothing open returns at once', async () => {
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'failed', message: 'x' });
    as(WEB);
    await call('task_update', { taskId: 'T-2', state: 'rejected', message: 'x' });
    as(ORCH);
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
    as(API);
    await call('task_update', { taskId: 'T-1', state: 'completed', message: 'done' });
    as(ORCH);
    const w = await call('task_wait', { timeoutSeconds: 0 });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'api', sessionId: API, kind: 'stopped', state: 'idle', confidence: 'confirmed' });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'logs', sessionId: SHELL, kind: 'stopped', state: 'idle', confidence: 'confirmed' });
    expect((await call('task_wait', { cursor: w.cursor, timeoutSeconds: 2 })).timedOut).toBe(true);
    as(WEB);
    const [peer] = await call('task_send', { to: 'api', message: 'ask' });
    as(WEB);
    const ww = await call('task_wait', { timeoutSeconds: 0 });
    log.append('team', 'worker.attention', { projectId: 'team', label: 'api', sessionId: API, kind: 'stalled', state: 'idle', reason: peer.taskId, confidence: 'confirmed' });
    expect((await call('task_wait', { cursor: ww.cursor, timeoutSeconds: 2 })).attention[0]).toMatchObject({ label: 'api', kind: 'stalled', tasks: [peer.taskId] });
  });

  test('marks a stalled task and rejects a bad cursor or returnWhen', async () => {
    store.tasks.get('team/T-1').metadata[ITERM_META].stalled = true;
    as(API);
    await call('task_update', { taskId: 'T-2', state: 'working' }).catch(() => {});
    as(ORCH);
    store.tasks.get('team/T-1').metadata[ITERM_META].stalled = true;
    log.append('team', 'task.updated', { projectId: 'team', taskId: 'T-1', contextId: 'c', status: { state: 'TASK_STATE_SUBMITTED' }, from: 'orchestrator', to: 'api', by: 'system' });
    const r = await call('task_wait', { timeoutSeconds: 0, cursor: (await call('task_wait', { timeoutSeconds: 0 })).cursor });
    expect(r.changed).toEqual([]);
    expect(await errorOf(call('task_wait', { cursor: 'junk' }))).toMatch(/Invalid cursor/);
    expect(await errorOf(call('task_wait', { returnWhen: 'some' }))).toMatch(/returnWhen/);
  });

  test('a cursor from before the log was trimmed is flagged', async () => {
    const small = new EventLog(home, { max: 3, keep: 2 });
    tools = new TaskTools({ store: new FakeTaskStore(small), projects, events: small, self: () => pane, send: async () => [], now: () => clock, sleep: async ms => { clock += ms; } });
    const cursor = (await tools.call('task_wait', { timeoutSeconds: 0 })).cursor;
    for (let i = 0; i < 5; i++) small.append('team', 'worker.status', { label: 'api' });
    const r = await tools.call('task_wait', { cursor, timeoutSeconds: 0 });
    expect(r.truncated).toBe(true);
  });
});
