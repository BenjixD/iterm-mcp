import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../src/ProjectStore.js';
import EventLog from '../../src/EventLog.js';
import WorkerMonitor, { stallNudgeText, type MonitorOptions } from '../../src/WorkerMonitor.js';
import TaskStore from '../../src/TaskStore.js';
import { TEAM_EXTENSION_URI, type Task, type TaskState } from '../../src/A2ATypes.js';
import type { TaskFilter, UpdateTaskInput } from '../../src/TaskStore.js';
import type { PaneRead } from '../../src/ItermScript.js';

/** The iterm-mcp metadata of a task. */
type Meta = { to: string; stalled?: boolean; stallNudged?: boolean; [key: string]: unknown };
const metaOf = (task: Task | undefined) => task!.metadata![TEAM_EXTENSION_URI] as Meta;

const box = (body: string[], opts: { busy?: boolean } = {}) => [
  ...body.map(l => `     ${l}`),
  '',
  '  ┃',
  '  ┃  Build · Claude Sonnet 5.5 Anthropic',
  '  ╹' + '▀'.repeat(80),
  opts.busy ? '   ⬝■■■⬝ esc interrupt   ctrl+p commands' : '  …/repo  ctrl+p commands',
].join('\n');
const approvalScreen = [
  '     Running the build',
  '  △ Permission required',
  '    $ git push origin feature',
  '    Allow once   Always allow   Reject',
  '  ┃',
  '  ┃  Build · Claude Sonnet 5.5 Anthropic',
  '  ╹' + '▀'.repeat(80),
  '  …/repo  ctrl+p commands',
].join('\n');

/** A fake of TaskStore with the semantics the monitor relies on: any update clears the flags unless it sets them. */
class FakeTasks {
  tasks: Task[] = [];
  listCalls = 0;
  add(id: string, to: string, state: TaskState = 'TASK_STATE_WORKING', toSessionId?: string) {
    this.tasks.push({
      id, contextId: 'c', status: { state, timestamp: new Date(0).toISOString() }, history: [{ messageId: 'm', role: 'ROLE_USER', parts: [] }],
      metadata: { [TEAM_EXTENSION_URI]: { projectId: 'team', from: 'orchestrator', to, toSessionId, createdAt: new Date(0).toISOString() } },
    });
  }
  list(_projectId: string, filter: TaskFilter = {}) {
    this.listCalls++;
    return this.tasks.filter(t => (!filter.to || metaOf(t).to === filter.to) && (!filter.states || filter.states.includes(t.status.state)));
  }
  update(_projectId: string, id: string, input: UpdateTaskInput) {
    const t = this.tasks.find(x => x.id === id)!;
    const meta = metaOf(t);
    delete meta.stalled; delete meta.stallNudged;
    if (input.stalled) meta.stalled = true;
    if (input.stallNudged) meta.stallNudged = true;
    if (input.by !== 'system') {
      t.history!.push({ messageId: `m${t.history!.length}`, role: 'ROLE_USER', parts: [] });
      if (input.state) t.status = { state: input.state, timestamp: new Date(this.now).toISOString() };
    }
    this.log.push({ id, ...input });
    return t;
  }
  now = 0;
  log: unknown[] = [];
  meta = (id: string) => metaOf(this.tasks.find(t => t.id === id));
}

let home: string;
let store: ProjectStore;
let log: EventLog;
let screens: Record<string, string>;
let live: Set<string>;
let tasks: FakeTasks;
let taskStore: Pick<TaskStore, 'list' | 'update'>;
let sent: Array<{ sessionId: string; text: string }>;
let t: number;
let sendOk: boolean;
const fakeReads = async (ids: string[]) => new Map<string, PaneRead>(ids.map(id => [id, screens[id] === undefined ? { error: 'not found' } : { contents: screens[id] }]));
const monitor = (opts: MonitorOptions = {}) => new WorkerMonitor({
  store, log,
  livePanes: async () => live,
  readScreens: fakeReads,
  now: () => t,
  tasks: taskStore,
  send: async (sessionId: string, text: string) => { sent.push({ sessionId, text }); return sendOk; },
}, { taskIdleMs: 60_000, stallMs: 120_000, ...opts });
const poll = async (m: WorkerMonitor, at: number) => { t = at; tasks.now = at; await m.poll(); await m.poll(); };
const attention = () => log.entries('team').filter(e => e.name === 'worker.attention').map(e => e.data);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-tasks-'));
  store = new ProjectStore(home);
  log = new EventLog(home);
  store.create({ name: 'Team' });
  store.addSession('team', { sessionId: 'W1', label: 'api', kind: 'agent' });
  store.addSession('team', { sessionId: 'W2', label: 'web', kind: 'agent' });
  screens = { W1: box(['I read the files.']), W2: box(['Hi, on it.']) };
  live = new Set(['W1', 'W2']);
  tasks = new FakeTasks();
  taskStore = tasks;
  sent = [];
  sendOk = true;
  t = 0;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('cost of a poll', () => {
  test('lists the project\'s tasks once per poll, however many agents are idle', async () => {
    tasks.add('T-1', 'api');
    tasks.add('T-2', 'web');
    const m = monitor();
    await m.poll();
    expect(tasks.listCalls).toBe(0); // nothing confirmed yet
    await m.poll();
    expect(tasks.listCalls).toBe(1);
    await m.poll();
    expect(tasks.listCalls).toBe(2);
  });

  test('each agent only gets its own tasks', async () => {
    tasks.add('T-1', 'api');
    tasks.add('T-2', 'web');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    expect(sent.map(s => [s.sessionId, s.text])).toEqual([
      ['W1', stallNudgeText('T-1')],
      ['W2', stallNudgeText('T-2')],
    ]);
  });

  test('does not list tasks when no agent is confirmed idle', async () => {
    tasks.add('T-1', 'api');
    screens.W1 = box(['Working'], { busy: true });
    screens.W2 = box(['Working'], { busy: true });
    await poll(monitor(), 0);
    expect(tasks.listCalls).toBe(0);
  });

  test('asks which panes are live only when a project has an agent session', async () => {
    let asked = 0;
    const m = new WorkerMonitor({ store, log, livePanes: async () => { asked++; return live; }, readScreens: fakeReads, now: () => t, tasks }, {});
    store.removeSession('team', 'W1');
    store.removeSession('team', 'W2');
    store.addSession('team', { sessionId: 'SH', label: 'logs', kind: 'shell' });
    await m.poll();
    expect(asked).toBe(0);
    store.addSession('team', { sessionId: 'W1', label: 'api', kind: 'agent' });
    await m.poll();
    expect(asked).toBe(1);
  });
});

describe('stalled tasks', () => {
  test('an idle agent with an open task is nudged once after the idle time, with the exact text', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_SUBMITTED');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 59_000);
    expect(sent).toEqual([]);
    await poll(m, 60_000);
    expect(sent).toEqual([{ sessionId: 'W1', text: '[iterm-mcp] You stopped without updating task T-1. Call task_update for it: working, input-required, completed or failed.' }]);
    expect(sent[0].text).toBe(stallNudgeText('T-1'));
    expect(tasks.log).toEqual([{ id: 'T-1', by: 'system', stallNudged: true }]);
    await poll(m, 70_000);
    await poll(m, 100_000);
    await poll(m, 170_000);
    expect(sent).toHaveLength(1);
    expect(attention()).toEqual([]);
  });

  test('still idle and not updated 2 minutes after the nudge: flagged stalled, worker.attention once', async () => {
    tasks.add('T-1', 'api');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    await poll(m, 179_000);
    expect(tasks.meta('T-1').stalled).toBeUndefined();
    await poll(m, 180_000);
    expect(tasks.log[1]).toEqual({ id: 'T-1', by: 'system', stalled: true, stallNudged: true });
    expect(attention()).toEqual([{ projectId: 'team', label: 'api', sessionId: 'W1', confidence: 'confirmed', kind: 'stalled', state: 'idle', reason: 'T-1' }]);
    await poll(m, 400_000);
    await poll(m, 800_000);
    expect(attention()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(tasks.log).toHaveLength(2);
  });

  test('an update clears the flags and the timers start over', async () => {
    tasks.add('T-1', 'api');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    expect(tasks.meta('T-1').stallNudged).toBe(true);
    tasks.update('team', 'T-1', { by: 'api', message: 'still on it' });
    expect(tasks.meta('T-1').stallNudged).toBeUndefined();
    await poll(m, 100_000);
    await poll(m, 159_000);
    expect(sent).toHaveLength(1);
    await poll(m, 160_000);
    expect(sent).toHaveLength(2);
    // The update that came after the first nudge also keeps it from being flagged.
    await poll(m, 270_000);
    expect(attention()).toEqual([]);
    await poll(m, 280_000);
    expect(attention()).toHaveLength(1);
  });

  test('an update that comes while the pane is idle restarts the idle timer', async () => {
    tasks.add('T-1', 'api');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 50_000);
    tasks.update('team', 'T-1', { by: 'orchestrator', message: 'hint' });
    await poll(m, 60_000);
    await poll(m, 100_000);
    expect(sent).toEqual([]);
    await poll(m, 120_000);
    expect(sent).toHaveLength(1);
  });

  test('working again stops the clock; the nudge is not repeated and the stall timer restarts', async () => {
    tasks.add('T-1', 'api');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    screens.W1 = box(['Reading files'], { busy: true });
    await poll(m, 100_000);
    screens.W1 = box(['Done reading.']);
    await poll(m, 400_000);
    expect(attention()).toEqual([]);
    await poll(m, 519_000);
    expect(attention()).toEqual([]);
    await poll(m, 520_000);
    expect(attention()).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  test('approval prompts and working panes do not count as idle', async () => {
    tasks.add('T-1', 'api');
    tasks.add('T-2', 'web');
    screens.W1 = approvalScreen;
    screens.W2 = box(['Building'], { busy: true });
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    await poll(m, 600_000);
    expect(sent).toEqual([]);
    expect(tasks.log).toEqual([]);
    expect(attention().map(a => a.kind)).toEqual(['approval']);
    // Once the prompt is answered the minute counts from then.
    screens.W1 = box(['Pushed.']);
    await poll(m, 610_000);
    await poll(m, 660_000);
    expect(sent).toEqual([]);
    await poll(m, 670_000);
    expect(sent.map(s => s.sessionId)).toEqual(['W1']);
  });

  test('only open tasks assigned to the pane count', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_INPUT_REQUIRED');
    tasks.add('T-2', 'api', 'TASK_STATE_COMPLETED');
    tasks.add('T-3', 'other');
    tasks.add('T-4', 'api', 'TASK_STATE_WORKING', 'OLD-PANE');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 600_000);
    expect(sent).toEqual([]);
  });

  test('the orchestrator is never nudged or flagged', async () => {
    store.addSession('team', { sessionId: 'O1', label: 'orchestrator', kind: 'agent' });
    live.add('O1');
    screens.O1 = box(['Waiting.']);
    tasks.add('T-1', 'orchestrator');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    await poll(m, 600_000);
    expect(sent).toEqual([]);
    expect(attention()).toEqual([]);
    expect(tasks.log).toEqual([]);
  });

  test('a nudge that could not be typed is not recorded and is tried again', async () => {
    tasks.add('T-1', 'api');
    sendOk = false;
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    expect(tasks.log).toEqual([]);
    sendOk = true;
    await poll(m, 64_000);
    expect(tasks.meta('T-1').stallNudged).toBe(true);
    const typed = sent.length;
    await poll(m, 70_000);
    expect(sent).toHaveLength(typed);
  });

  test('the nudge time is saved, so a restarted monitor still flags the task on time', async () => {
    tasks.add('T-1', 'api');
    await poll(monitor(), 0);
    await poll(monitor(), 60_000);
    await poll(monitor(), 100_000);
    expect(sent).toHaveLength(1);
    await poll(monitor(), 170_000);
    expect(attention()).toEqual([]);
    await poll(monitor(), 215_000);
    expect(attention()).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
});

describe('with the real TaskStore', () => {
  test('nudge, stall and update round trip through the task files and events', async () => {
    const real = new TaskStore(home);
    const task = real.create('team', { from: 'orchestrator', to: 'api', toSessionId: 'W1', message: 'Add retries' });
    taskStore = real;
    const m = monitor();
    const round = async (at: number) => { t = at; await m.poll(); await m.poll(); };
    const flags = () => metaOf(real.get('team', task.id));
    await round(0);
    await round(60_000);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe(stallNudgeText(task.id));
    expect(flags().stallNudged).toBe(true);
    expect(flags().stalled).toBeUndefined();

    await round(180_000);
    expect(flags()).toMatchObject({ stallNudged: true, stalled: true });
    expect(attention()).toMatchObject([{ kind: 'stalled', reason: task.id, label: 'api' }]);
    const events = log.entries('team').filter(e => e.name === 'task.updated').map(e => [e.data.by, e.data.stalled]);
    expect(events).toEqual([['orchestrator', undefined], ['system', undefined], ['system', true]]);

    // The assignee updates: both flags are cleared and the clocks start over.
    real.update('team', task.id, { by: 'api', state: 'TASK_STATE_WORKING', message: 'on it' });
    expect(flags().stalled).toBeUndefined();
    expect(flags().stallNudged).toBeUndefined();
    await round(200_000);
    await round(259_000);
    expect(sent).toHaveLength(1);
    await round(260_000);
    expect(sent).toHaveLength(2);
  });
});
