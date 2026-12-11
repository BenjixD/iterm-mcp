import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import EventLog from '../../../src/events/EventLog.js';
import WorkerMonitor, { type MonitorDeps, type MonitorOptions } from '../../../src/tasks/WorkerMonitor.js';
import TaskStore from '../../../src/tasks/TaskStore.js';
import { finishedWork } from '../../../src/tasks/retireContext.js';
import { taskWakesOrchestrator } from '../../../src/events/prompt.js';
import MailBox, { mailText } from '../../../src/tasks/MailBox.js';
import { type Task, type TaskState } from '../../../src/protocol/types.js';
import { TEAM_EXTENSION_URI } from '../../../src/protocol/itermMeta.js';
import type { TaskFilter, UpdateTaskInput } from '../../../src/tasks/TaskStore.js';
import type { RetireContext } from '../../../src/worktrees/index.js';
import { approvalScreen, box, screenReads } from '../../helpers/opencodeScreens.js';

/** The iterm-mcp metadata of a task. */
type Meta = { to: string; stalled?: boolean; stallNudged?: boolean; [key: string]: unknown };
const metaOf = (task: Task | undefined) => task!.metadata![TEAM_EXTENSION_URI] as Meta;


/** A fake of TaskStore with the semantics the monitor relies on: any update clears the flags unless it sets them. */
class FakeTasks {
  tasks: Task[] = [];
  listCalls = 0;
  add(id: string, to: string, state: TaskState = 'TASK_STATE_WORKING', toSessionId?: string, text?: string) {
    this.tasks.push({
      id, contextId: 'c', status: { state, timestamp: new Date(0).toISOString() }, history: [{ messageId: 'm', role: 'ROLE_USER', parts: text ? [{ text }] : [] }],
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
    if (input.by !== 'system' || input.state) {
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
let tasks: FakeTasks;
let taskStore: Pick<TaskStore, 'list' | 'update'>;
let sent: Array<{ sessionId: string; text: string }>;
let t: number;
let sendOk: boolean;
let mail: MailBox;
let hidden: { text: string; label: string; sessionId: string }[];
let hiddenResult: boolean | Error;
let exitedPanes: Set<string>;
const fakeReads = screenReads(() => screens);
const monitor = (opts: MonitorOptions = {}) => new WorkerMonitor({
  store, log,
  readScreens: fakeReads,
  now: () => t,
  tasks: taskStore,
  mail,
  agentsExited: async (ids: string[]) => new Set(ids.filter(id => exitedPanes.has(id))),
  deliverHidden: async (agent: { sessionId: string }, text: string, label: string) => {
    if (hiddenResult instanceof Error) throw hiddenResult;
    if (hiddenResult) hidden.push({ text, label, sessionId: agent.sessionId });
    return hiddenResult;
  },
  send: async (sessionId: string, text: string) => { sent.push({ sessionId, text }); return sendOk; },
}, { taskIdleMs: 60_000, stallMs: 120_000, ...opts });
const poll = async (m: WorkerMonitor, at: number) => { t = at; tasks.now = at; await m.poll(); await m.poll(); };
const attention = () => log.entries('team').filter(e => e.name === 'worker.attention').map(e => e.data);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-tasks-'));
  store = new ProjectStore(home);
  log = new EventLog(home);
  store.create({ name: 'Team' });
  store.addMember('team', { sessionId: 'W1', label: 'api', kind: 'agent' });
  store.addMember('team', { sessionId: 'W2', label: 'web', kind: 'agent' });
  screens = { W1: box(['I read the files.']), W2: box(['Hi, on it.']) };
  tasks = new FakeTasks();
  taskStore = tasks;
  sent = [];
  sendOk = true;
  t = 0;
  mail = new MailBox(home, () => t);
  exitedPanes = new Set();
  hidden = [];
  hiddenResult = false;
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
      ['W1', mailText([], ['T-1'])],
      ['W2', mailText([], ['T-2'])],
    ]);
  });

  test('does not list tasks when no agent is confirmed idle', async () => {
    tasks.add('T-1', 'api');
    screens.W1 = box(['Working'], { busy: true });
    screens.W2 = box(['Working'], { busy: true });
    await poll(monitor(), 0);
    expect(tasks.listCalls).toBe(0);
  });

  test('reads no panes when a project has no agent session', async () => {
    let asked = 0;
    const m = new WorkerMonitor({ store, log, readScreens: async ids => { asked++; return fakeReads(ids); }, now: () => t, tasks }, {});
    store.removeMember('team', 'W1');
    store.removeMember('team', 'W2');
    store.addMember('team', { sessionId: 'SH', label: 'logs', kind: 'shell' });
    await m.poll();
    expect(asked).toBe(0);
    store.addMember('team', { sessionId: 'W1', label: 'api', kind: 'agent' });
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
    expect(sent).toEqual([{ sessionId: 'W1', text: '[iterm-mcp] T-1 is open and you stopped: task_update it' }]);
    expect(sent[0].text).toBe(mailText([], ['T-1']));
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
    store.addMember('team', { sessionId: 'O1', label: 'orchestrator', kind: 'agent' });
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

describe('false alarms', () => {
  const stopped = () => attention().filter(a => a.kind === 'stopped');
  /** Polls every 20 s from `from` to `to`, twice each as `poll` does. */
  const through = async (m: WorkerMonitor, from: number, to: number) => { for (let at = from; at <= to; at += 20_000) await poll(m, at); };

  test('a pane seen working on a single poll is not stopped, even when the polls in between read idle', async () => {
    tasks.add('T-1', 'api');
    const m = monitor({ stoppedMs: 1_000 });
    await poll(m, 0); // idle, confirmed
    t = 500;
    screens.W1 = box(['Reading'], { busy: true });
    await m.poll(); // working, seen once
    screens.W1 = box(['Done reading.']);
    t = 600;
    await m.poll(); // idle again, not confirmed
    t = 2_000;
    await m.poll(); // idle, confirmed
    expect(stopped()).toEqual([]);
    t = 3_100;
    await m.poll();
    expect(stopped()).toHaveLength(1);
  });

  test('the idle time does not run while nobody looked (monitor off, pane unreadable)', async () => {
    tasks.add('T-1', 'api');
    const m = monitor();
    screens.W1 = box(['Working'], { busy: true });
    await poll(m, 0);
    screens.W1 = box(['Done.']);
    await poll(m, 10_000);
    await poll(m, 100_000);
    await through(m, 120_000, 640_000);
    expect(stopped()).toEqual([]); // 540 s since it was last seen after the gap
    await through(m, 660_000, 720_000);
    expect(stopped()).toHaveLength(1);
    expect(stopped()[0].reason).toMatch(/10 minutes ago/);
  });

  test('a prompt or an unsent brief in between restarts the idle time', async () => {
    tasks.add('T-1', 'api');
    const m = monitor();
    screens.W1 = box(['Working'], { busy: true });
    await poll(m, 0);
    screens.W1 = box(['Done.']);
    await through(m, 20_000, 400_000);
    screens.W1 = approvalScreen;
    await poll(m, 420_000);
    screens.W1 = box(['Pushed.']);
    await through(m, 440_000, 1_000_000);
    expect(stopped()).toEqual([]);
    await through(m, 1_020_000, 1_060_000);
    expect(stopped()).toHaveLength(1);
  });

  test('a task queued behind one the worker is busy with is not flagged; the one being worked on carries the alarm', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_WORKING');
    tasks.add('T-2', 'api', 'TASK_STATE_SUBMITTED');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    await poll(m, 180_000);
    await poll(m, 900_000);
    expect(sent.map(s => s.text)).toEqual([mailText([], ['T-1'])]);
    expect(tasks.log).toEqual([{ id: 'T-1', by: 'system', stallNudged: true }, { id: 'T-1', by: 'system', stalled: true, stallNudged: true }]);
    expect(attention().filter(a => a.kind === 'stalled').map(a => a.reason)).toEqual(['T-1']);
  });

  test('a lone submitted task of an idle worker is still nudged', async () => {
    tasks.add('T-2', 'api', 'TASK_STATE_SUBMITTED');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    expect(sent.map(s => s.text)).toEqual([mailText([], ['T-2'])]);
  });

  describe('on-call roles and idle workers with nothing open', () => {
    beforeEach(() => {
      store.addMember('team', { sessionId: 'R1', label: 'reviewer', kind: 'agent', roleKind: 'reviewer' });
      store.addMember('team', { sessionId: 'WA1', label: 'watcher', kind: 'agent', roleKind: 'watcher' });
      screens.R1 = box(['Waiting for a PR to review.']);
      screens.WA1 = box(['Watching.']);
    });

    test('never alarm and are never pointed at anything, however long they wait', async () => {
      tasks.add('T-1', 'api', 'TASK_STATE_COMPLETED');
      tasks.add('T-2', 'reviewer', 'TASK_STATE_COMPLETED');
      tasks.add('T-3', 'watcher', 'TASK_STATE_CANCELED');
      const m = monitor();
      for (const [at, working] of [[0, true], [10_000, false]] as const) {
        screens.R1 = box(['Reviewing'], { busy: working });
        screens.WA1 = box(['Watching'], { busy: working });
        await poll(m, at);
      }
      await through(m, 20_000, 3_600_000 / 6);
      expect(attention()).toEqual([]);
      expect(sent).toEqual([]);
      expect(tasks.log).toEqual([]);
    });

    test('an idle developer with nothing open is not flagged either', async () => {
      screens.W1 = box(['Working'], { busy: true });
      const m = monitor();
      await poll(m, 0);
      screens.W1 = box(['Finished.']);
      await through(m, 20_000, 1_800_000 / 3);
      expect(attention()).toEqual([]);
      expect(sent).toEqual([]);
    });

    test('unread mail is pointed at but not reported as unread while they wait with nothing open', async () => {
      mail.notify('team', 'reviewer', 'T-9', 'R1');
      mail.notify('team', 'api', 'T-8', 'W1');
      const m = monitor();
      await poll(m, 0);
      await poll(m, 40_000);
      await m.poll();
      expect(sent.filter(s => s.sessionId === 'R1')).toHaveLength(2);
      expect(attention().map(a => [a.label, a.kind])).toEqual([['api', 'unread']]);
    });

    test('with a task open they are watched like anyone else', async () => {
      tasks.add('T-5', 'reviewer', 'TASK_STATE_SUBMITTED');
      const m = monitor();
      await poll(m, 0);
      await poll(m, 60_000);
      expect(sent).toEqual([{ sessionId: 'R1', text: mailText([], ['T-5']) }]);
    });
  });
});

describe('open tasks that go stale', () => {
  const read = (label: string, ...ids: string[]) => { for (const id of ids) mail.notify('team', label, id, label === 'api' ? 'W1' : 'W2'); mail.markRead('team', label, ids); };
  const state = (id: string) => tasks.tasks.find(x => x.id === id)!.status.state;

  test('an FYI task is completed once the worker has read it, without a word to anyone', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_SUBMITTED', undefined, 'FYI, no reply needed: main moved.');
    read('api', 'T-1');
    const m = monitor();
    await poll(m, 0);
    expect(state('T-1')).toBe('TASK_STATE_COMPLETED');
    expect(tasks.log).toEqual([{ id: 'T-1', by: 'system', state: 'TASK_STATE_COMPLETED', message: expect.any(String) }]);
    await poll(m, 600_000);
    expect(sent).toEqual([]);
    expect(attention()).toEqual([]);
  });

  test('an FYI task still unread is left alone and pointed at', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_SUBMITTED', undefined, 'fyi, no reply needed: main moved.');
    mail.notify('team', 'api', 'T-1', 'W1');
    await poll(monitor(), 0);
    expect(state('T-1')).toBe('TASK_STATE_SUBMITTED');
    expect(sent.map(s => s.text)).toEqual([mailText(['T-1'])]);
  });

  test('an FYI that asks for something stays open even when read', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_SUBMITTED', undefined, 'FYI, please review X.');
    read('api', 'T-1');
    await poll(monitor(), 0);
    expect(state('T-1')).toBe('TASK_STATE_SUBMITTED');
  });

  test('an FYI that only mentions no action later stays open', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_SUBMITTED', undefined, 'FYI, please review; no action until Monday.');
    read('api', 'T-1');
    await poll(monitor(), 0);
    expect(state('T-1')).toBe('TASK_STATE_SUBMITTED');
  });

  test('a read task that does not start with FYI stays open', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_SUBMITTED', undefined, 'Please fix the FYI banner.');
    read('api', 'T-1');
    await poll(monitor(), 0);
    expect(state('T-1')).toBe('TASK_STATE_SUBMITTED');
  });

  test('a working pane with one read task still submitted shows it as working, after a while', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_SUBMITTED', undefined, 'Build the thing.');
    read('api', 'T-1');
    screens.W1 = box(['Building'], { busy: true });
    screens.W2 = box(['Building'], { busy: true });
    const m = monitor();
    await poll(m, 0);
    await poll(m, 29_000);
    expect(state('T-1')).toBe('TASK_STATE_SUBMITTED');
    expect(tasks.listCalls).toBe(0);
    await poll(m, 30_000);
    expect(state('T-1')).toBe('TASK_STATE_WORKING');
    expect(tasks.log).toEqual([{ id: 'T-1', by: 'system', state: 'TASK_STATE_WORKING' }]);
    await poll(m, 90_000);
    expect(tasks.log).toHaveLength(1);
  });

  test('a task not read yet, or several to choose from, is not guessed at', async () => {
    tasks.add('T-1', 'api', 'TASK_STATE_SUBMITTED');
    mail.notify('team', 'api', 'T-1', 'W1');
    tasks.add('T-2', 'web', 'TASK_STATE_SUBMITTED');
    tasks.add('T-3', 'web', 'TASK_STATE_SUBMITTED');
    read('web', 'T-2', 'T-3');
    screens.W1 = box(['Building'], { busy: true });
    screens.W2 = box(['Building'], { busy: true });
    const m = monitor();
    await poll(m, 0);
    await poll(m, 60_000);
    expect(tasks.log).toEqual([]);
  });

  test('the orchestrator is not woken by these changes', () => {
    const change = { projectId: 'team', taskId: 'T-1', status: { state: 'TASK_STATE_COMPLETED' }, from: 'orchestrator', to: 'api' };
    expect(taskWakesOrchestrator({ ...change, by: 'system' })).toBe(false);
    expect(taskWakesOrchestrator({ ...change, by: 'api' })).toBe(true);
    expect(taskWakesOrchestrator({ ...change, by: 'system', stalled: true })).toBe(true);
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
    expect(sent[0].text).toBe(mailText([], [task.id]));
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

describe('mail', () => {
  const unread = (label: string) => mail.unread('team', label);
  const SHELL_SCREEN = '~/repo $ ';

  test('an unread task is pointed at once the pane is confirmed idle, with ids only', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    mail.notify('team', 'api', 'T-9', 'W1');
    const m = monitor();
    await m.poll();
    expect(sent).toEqual([]); // not confirmed yet
    await m.poll();
    expect(sent).toEqual([{ sessionId: 'W1', text: '[iterm-mcp] 2 tasks need you (T-7, T-9): task_list' }]);
    expect(unread('api').map(i => i.pushes)).toEqual([1, 1]);
  });

  test('nothing is typed into a working pane, and the pointer comes when it goes idle', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    screens.W1 = box(['Building'], { busy: true });
    const m = monitor();
    await poll(m, 0);
    await poll(m, 600_000);
    expect(sent).toEqual([]);
    screens.W1 = box(['Done.']);
    await poll(m, 601_000);
    expect(sent.map(x => x.text)).toEqual(['[iterm-mcp] 1 task needs you (T-7): task_list']);
  });

  test('nothing is typed over an approval prompt or into the orchestrator', async () => {
    store.addMember('team', { sessionId: 'O1', label: 'orchestrator', kind: 'agent' });
    screens.O1 = box(['Waiting.']);
    mail.notify('team', 'orchestrator', 'T-1', 'O1');
    mail.notify('team', 'web', 'T-2', 'W2');
    screens.W2 = approvalScreen;
    const m = monitor();
    await poll(m, 0);
    await poll(m, 600_000);
    expect(sent).toEqual([]);
  });

  test('one line covers every unread task and a stalled one', async () => {
    tasks.add('T-20', 'api');
    const m = monitor();
    await poll(m, 0);
    mail.notify('team', 'api', 'T-7', 'W1');
    await m.poll();
    expect(sent).toHaveLength(1);
    mail.markRead('team', 'api', ['T-7']);
    sent.length = 0;
    mail.notify('team', 'api', 'T-7', 'W1');
    await poll(m, 60_000);
    expect(sent).toEqual([{ sessionId: 'W1', text: '[iterm-mcp] 1 task needs you (T-7): task_list; T-20 is open and you stopped: task_update it' }]);
    expect(tasks.meta('T-20').stallNudged).toBe(true);
  });

  test('a read in between means nothing is typed', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    const m = monitor();
    await m.poll();
    mail.markRead('team', 'api', ['T-7']);
    await m.poll();
    expect(sent).toEqual([]);
  });

  test('a failed typing is retried on the next poll and not counted', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    sendOk = false;
    const m = monitor();
    await poll(m, 0);
    expect(unread('api')[0].pushes).toBe(0);
    sendOk = true;
    await m.poll();
    expect(unread('api')[0].pushes).toBe(1);
  });

  test('the same task is not pointed at again within repushMs', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    const m = monitor({ repushMs: 30_000 });
    await poll(m, 0);
    await poll(m, 10_000);
    expect(sent).toHaveLength(1);
    await poll(m, 30_000);
    expect(sent).toHaveLength(2);
  });

  test('unread after two pointers raises worker.attention "unread" once', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    const m = monitor();
    await poll(m, 0);
    expect(attention()).toEqual([]);
    await poll(m, 40_000);
    expect(sent).toHaveLength(2);
    await m.poll();
    expect(attention()).toEqual([expect.objectContaining({ kind: 'unread', label: 'api', sessionId: 'W1', reason: 'T-7', taskIds: ['T-7'], state: 'idle' })]);
    await poll(m, 80_000);
    await poll(m, 120_000);
    expect(attention().filter(a => a.kind === 'unread')).toHaveLength(1);
    expect(sent).toHaveLength(4); // still pointed at, but reported once
  });

  test('a new change starts a new episode: pointers and the report start over', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 40_000);
    await m.poll();
    expect(attention()).toHaveLength(1);
    mail.markRead('team', 'api', ['T-7']);
    mail.notify('team', 'api', 'T-7', 'W1');
    await poll(m, 80_000);
    expect(unread('api')[0]).toMatchObject({ pushes: 1 });
    expect(attention()).toHaveLength(1);
    await poll(m, 120_000);
    expect(attention()).toHaveLength(2);
  });

  test('unread longer than unreadMs after a pointer is reported even with one pointer', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    const m = monitor({ unreadMs: 600_000 });
    await poll(m, 0);
    expect(unread('api')[0].pushes).toBe(1);
    screens.W1 = box(['Working'], { busy: true });
    await poll(m, 599_000);
    expect(attention()).toEqual([]);
    await poll(m, 600_000);
    expect(attention()).toEqual([expect.objectContaining({ kind: 'unread', reason: 'T-7', state: 'working' })]);
  });

  test('an exited agent gets nothing typed; the unread tasks are reported instead, once', async () => {
    mail.notify('team', 'api', 'T-7', 'W1');
    mail.notify('team', 'api', 'T-9', 'W1');
    screens.W1 = SHELL_SCREEN;
    exitedPanes.add('W1');
    const m = monitor();
    await poll(m, 0);
    await poll(m, 600_000);
    expect(sent).toEqual([]);
    expect(attention().map(a => [a.kind, a.reason, a.taskIds])).toEqual([['exited', expect.any(String), undefined], ['unread', 'T-7, T-9', ['T-7', 'T-9']]]);
    expect(unread('api')).toHaveLength(2);
  });

  test('mail from before the agent moved to another pane is not pointed at in the new one', async () => {
    mail.notify('team', 'api', 'T-7', 'OLD-PANE');
    const m = monitor();
    await poll(m, 0);
    expect(sent).toEqual([]);
  });

  test('more than five ids are counted, not listed', async () => {
    for (const id of ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'T-7']) mail.notify('team', 'api', id, 'W1');
    const m = monitor();
    await poll(m, 0);
    expect(sent.map(x => x.text)).toEqual(['[iterm-mcp] 7 tasks need you (T-1, T-2, T-3, T-4, T-5 +2 more): task_list']);
  });

  describe('hidden delivery', () => {
    test('a pointer goes through deliverHidden with a short label, and nothing is typed', async () => {
      hiddenResult = true;
      mail.notify('team', 'api', 'T-7', 'W1');
      mail.notify('team', 'api', 'T-9', 'W1');
      await poll(monitor(), 0);
      expect(sent).toEqual([]);
      expect(hidden).toEqual([{ sessionId: 'W1', text: '[iterm-mcp] 2 tasks need you (T-7, T-9): task_list', label: 'iterm-mcp: 2 tasks need you' }]);
      expect(unread('api').map(i => i.pushes)).toEqual([1, 1]);
    });

    test('it is typed when the agent has no hidden route or it fails', async () => {
      mail.notify('team', 'api', 'T-7', 'W1');
      const m = monitor({ repushMs: 5_000 });
      await poll(m, 0);
      expect(sent).toHaveLength(1);
      hiddenResult = new Error('opencode is down');
      await poll(m, 10_000);
      expect(sent).toHaveLength(2);
      expect(hidden).toEqual([]);
    });
  });
});

describe('retiring finished workers', () => {
  const asks: Array<{ label: string; context: RetireContext }> = [];
  const withRetire = (retire: MonitorDeps['retire']) => new WorkerMonitor({ store, log, readScreens: fakeReads, now: () => t, tasks: taskStore, mail, retire }, { taskIdleMs: 60_000, stallMs: 120_000 });
  const retiring = () => withRetire(async (_project, agent, context) => { asks.push({ label: agent.label, context: context() }); });
  beforeEach(() => { asks.length = 0; });

  test('is asked for each idle agent pane, with its open tasks and its last work', async () => {
    tasks.add('T-1', 'web', 'TASK_STATE_WORKING');
    tasks.add('T-2', 'web', 'TASK_STATE_COMPLETED');
    await poll(retiring(), 5_000);
    expect(asks.map(a => a.label).sort()).toEqual(['api', 'web']);
    expect(asks.find(a => a.label === 'api')!.context).toMatchObject({ idle: true, openTasks: 0 });
    expect(asks.find(a => a.label === 'web')!.context).toMatchObject({ idle: true, openTasks: 1 });
  });

  test('is not asked for a pane that is working or shows a prompt', async () => {
    screens = { W1: approvalScreen, W2: box(['Hi, on it.'], { busy: true }) };
    await poll(retiring(), 5_000);
    expect(asks).toEqual([]);
  });

  test('a completion nobody noted is noted on the first poll, so the worker still retires', async () => {
    const file = join(home, 'projects.json');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const member = (id: string) => ({ id, role: 'r', agent: 'claude', worktree: false, checks: [], start: 'now', state: 'active' });
    data.projects[0].charter = { template: 't', approval: 'orchestrator-only', retire: 'close', external: 'ask', externalTools: [], externalRead: [], members: [member('api'), member('web')] };
    writeFileSync(file, JSON.stringify(data));
    const real = new TaskStore(home);
    const done = real.create('team', { from: 'orchestrator', to: 'api', toSessionId: 'W1', message: 'Add retries' });
    real.update('team', done.id, { by: 'api', state: 'TASK_STATE_COMPLETED', message: 'Done' });
    real.create('team', { from: 'orchestrator', to: 'web', toSessionId: 'W2', message: 'Still going' });
    taskStore = real;
    const noted = () => JSON.parse(readFileSync(join(home, 'projects', 'team', 'retire.json'), 'utf8'));
    await poll(retiring(), 5_000);
    expect(Object.keys(noted())).toEqual(['api']);
    expect(noted().api.completedAt).toBe(Date.parse(real.get('team', done.id)!.status.timestamp!));
  });

  test('a task the monitor closed as an FYI is not a worker finishing its work', () => {
    const real = new TaskStore(home);
    const fyi = real.create('team', { from: 'orchestrator', to: 'api', toSessionId: 'W1', message: 'FYI, no reply needed: hi' });
    real.update('team', fyi.id, { by: 'system', state: 'TASK_STATE_COMPLETED', message: 'Informational: closed once read.' });
    expect(finishedWork(real, 'team', 'api', 'W1')).toEqual({ openTasks: 0 });
    const own = real.create('team', { from: 'orchestrator', to: 'api', toSessionId: 'W1', message: 'Do it' });
    real.update('team', own.id, { by: 'api', state: 'TASK_STATE_COMPLETED', message: 'Done' });
    expect(finishedWork(real, 'team', 'api', 'W1').completedAt).toBeGreaterThan(0);
  });

  test('a retire that is slow neither holds up the poll nor starts twice', async () => {
    let started = 0;
    const m = withRetire(() => { started++; return new Promise(() => undefined); });
    await poll(m, 5_000);
    await poll(m, 10_000);
    expect(started).toBe(2);
  });

  test('a failing retire does not stop the poll', async () => {
    const m = withRetire(async () => { throw new Error('boom'); });
    await expect(poll(m, 5_000)).resolves.toBeUndefined();
  });
});
