import { TEAM_EXTENSION_URI } from '../../../src/protocol/itermMeta.js';
import * as fs from 'node:fs';
import { describe, expect, test, beforeEach, afterEach, jest } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import EventLog, { decodeCursor, encodeCursor } from '../../../src/events/EventLog.js';
import WorkerMonitor, { MONITOR_TAIL_LINES, type MonitorDeps, type MonitorOptions } from '../../../src/tasks/WorkerMonitor.js';
import { EventHub, eventTypeList, serveStream } from '../../../src/events/EventHub.js';
import { approvalScreen, box, screenReads } from '../../helpers/opencodeScreens.js';
import { until } from '../../helpers/until.js';


/** Event and JSON-RPC payloads: the shape is what each test checks. */
type Json = Record<string, any>;

let home: string;
let store: ProjectStore;
let log: EventLog;
let screens: Record<string, string>;
const fakeReads = screenReads(() => screens);
const monitor = (opts: MonitorOptions & Partial<MonitorDeps> = {}) => new WorkerMonitor({
  store, log,
  readScreens: fakeReads,
  now: opts.now,
  tasks: opts.tasks,
  agentsExited: opts.agentsExited,
}, opts);
const names = (projectId = 'team') => log.entries(projectId).map(e => `${e.name}:${e.data.kind}`);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-ev-'));
  store = new ProjectStore(home);
  log = new EventLog(home);
  store.create({ name: 'Team' });
  store.addMember('team', { sessionId: 'W1', label: 'api', kind: 'agent' });
  store.addMember('team', { sessionId: 'W2', label: 'web', kind: 'agent' });
  screens = { W1: box(['Reading files'], { busy: true }), W2: box(['Hi, on it.']) };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('EventLog', () => {
  test('appends with growing seq and reads after a position', () => {
    log.append('team', 'worker.attention', { label: 'a' });
    log.append('team', 'worker.attention', { label: 'b' });
    expect(log.lastSeq('team')).toBe(2);
    expect(log.after('team', 1).map(e => e.seq)).toEqual([2]);
    expect(log.entries('team')[0].eventId).toBe('team:1');
  });
  test('cursors round-trip; foreign cursors are rejected', () => {
    expect(decodeCursor(encodeCursor({ team: 3, other: 0 }))).toEqual({ team: 3, other: 0 });
    expect(decodeCursor('not-ours')).toBeUndefined();
  });
  test('resume reports a gap when events were trimmed, the log was reset, or they are older than maxAgeMs', () => {
    const small = new EventLog(home, { max: 5, keep: 3 });
    for (let i = 0; i < 6; i++) small.append('team', 'worker.attention', { i });
    expect(small.entries('team')[0]?.seq).toBe(4);
    expect(small.resume(['team'], { team: 1 })).toEqual({ start: { team: 3 }, truncated: true });
    expect(small.resume(['team'], { team: 5 })).toEqual({ start: { team: 5 }, truncated: false });
    // Behind the cursor (the log was reset): from the oldest entry kept.
    expect(small.resume(['team'], { team: 99 })).toEqual({ start: { team: 3 }, truncated: true });
    const now = Date.parse(small.entries('team')[2].timestamp) + 60_000;
    expect(small.resume(['team'], { team: 3 }, 1_000, now)).toEqual({ start: { team: 6 }, truncated: true });
  });
});

describe('EventLog incremental reads', () => {
  test('after() returns only what was appended since, however often it is called', () => {
    expect(log.after('team', 0)).toEqual([]);
    log.append('team', 'worker.attention', { n: 1 });
    expect(log.after('team', 0).map(e => e.seq)).toEqual([1]);
    expect(log.after('team', 1)).toEqual([]);
    expect(log.after('team', 1)).toEqual([]);
    log.append('team', 'worker.attention', { n: 2 });
    log.append('team', 'worker.attention', { n: 3 });
    expect(log.after('team', 1).map(e => e.seq)).toEqual([2, 3]);
    // A reader that is behind the others still gets everything it has not seen.
    expect(log.after('team', 0).map(e => e.seq)).toEqual([1, 2, 3]);
    expect(log.after('team', 3)).toEqual([]);
  });

  test('another process appending is seen, and its seq numbers continue', () => {
    const other = new EventLog(home);
    log.append('team', 'worker.attention', { by: 'a' });
    expect(log.after('team', 0)).toHaveLength(1);
    other.append('team', 'worker.attention', { by: 'b' });
    log.append('team', 'worker.attention', { by: 'a' });
    other.append('team', 'worker.attention', { by: 'b' });
    expect(log.lastSeq('team')).toBe(4);
    expect(log.after('team', 1).map(e => [e.seq, e.data.by])).toEqual([[2, 'b'], [3, 'a'], [4, 'b']]);
    expect(other.after('team', 3).map(e => e.seq)).toEqual([4]);
  });

  test('a trim by another process does not lose or repeat events for a reader', () => {
    const reader = new EventLog(home);
    const writer = new EventLog(home, { max: 5, keep: 3 });
    for (let i = 0; i < 5; i++) writer.append('team', 'worker.attention', { i });
    expect(reader.after('team', 0).map(e => e.seq)).toEqual([1, 2, 3, 4, 5]);
    writer.append('team', 'worker.attention', { i: 5 }); // trims to seq 4..6
    expect(writer.entries('team')[0]?.seq).toBe(4);
    expect(reader.after('team', 5).map(e => e.seq)).toEqual([6]);
    expect(reader.lastSeq('team')).toBe(6);
    writer.append('team', 'worker.attention', { i: 6 });
    expect(reader.after('team', 6).map(e => e.seq)).toEqual([7]);
    expect(reader.after('team', 0).map(e => e.seq)).toEqual([4, 5, 6, 7]);
  });

  test('the writer\'s own trim keeps counting right', () => {
    const small = new EventLog(home, { max: 5, keep: 3 });
    for (let i = 0; i < 12; i++) small.append('team', 'worker.attention', { i });
    const seqs = small.entries('team').map(e => e.seq);
    expect(seqs[seqs.length - 1]).toBe(12);
    expect(seqs.length).toBeLessThanOrEqual(5);
    expect(small.lastSeq('team')).toBe(12);
    expect(new EventLog(home).lastSeq('team')).toBe(12);
  });

  test('a log that was deleted starts over', () => {
    log.append('team', 'worker.attention', {});
    log.append('team', 'worker.attention', {});
    expect(log.lastSeq('team')).toBe(2);
    rmSync(log.file('team'));
    expect(log.after('team', 0)).toEqual([]);
    expect(log.lastSeq('team')).toBe(0);
    expect(log.append('team', 'worker.attention', {}).seq).toBe(1);
    expect(log.after('team', 0).map(e => e.seq)).toEqual([1]);
  });

  test('a torn line is skipped, and a half-written last line waits for its newline', () => {
    log.append('team', 'worker.attention', {});
    fs.appendFileSync(log.file('team'), '{"seq":2,"eventId":"team:2",\n');
    log.append('team', 'worker.attention', {});
    expect(log.after('team', 0).map(e => e.seq)).toEqual([1, 2]);
    const entry = JSON.stringify({ seq: 3, eventId: 'team:3', name: 'worker.attention', timestamp: 't', projectId: 'team', data: {} });
    fs.appendFileSync(log.file('team'), entry.slice(0, 20));
    expect(log.after('team', 2)).toEqual([]);
    fs.appendFileSync(log.file('team'), entry.slice(20) + '\n');
    expect(log.after('team', 2).map(e => e.seq)).toEqual([3]);
  });
});

describe('WorkerMonitor', () => {
  test('STATUS lines mean nothing: a finished-looking worker produces no event', async () => {
    const m = monitor();
    await m.poll();
    await m.poll();
    screens.W1 = box(['Done.', 'STATUS: done — api ready']);
    await m.poll(); await m.poll(); await m.poll();
    expect(names()).toEqual([]);
  });

  test('one poll reads all of a project\'s agent panes with one call, last lines only', async () => {
    const calls: unknown[] = [];
    const m = new WorkerMonitor({ store, log, readScreens: async (ids: string[], tail: number) => { calls.push([ids, tail]); return fakeReads(ids); } }, {});
    await m.poll();
    expect(calls).toEqual([[['W1', 'W2'], MONITOR_TAIL_LINES]]);
  });

  test('one poll reads the agent panes of every project with one call', async () => {
    store.create({ name: 'Other' });
    store.addMember('other', { sessionId: 'W3', label: 'db', kind: 'agent' });
    screens.W3 = approvalScreen;
    const calls: unknown[] = [];
    const m = new WorkerMonitor({ store, log, readScreens: async (ids: string[], tail: number) => { calls.push([ids, tail]); return fakeReads(ids); } }, {});
    await m.poll(); await m.poll();
    expect(calls).toEqual([[['W1', 'W2', 'W3'], MONITOR_TAIL_LINES], [['W1', 'W2', 'W3'], MONITOR_TAIL_LINES]]);
    expect(names('other')).toEqual(['worker.attention:approval']);
  });

  test('a pane that is gone (reads as an error) is skipped', async () => {
    delete screens.W1;
    screens.W2 = approvalScreen;
    const m = new WorkerMonitor({ store, log, readScreens: fakeReads }, {});
    await m.poll(); await m.poll();
    expect(log.entries('team').map(e => e.data.label)).toEqual(['web']);
  });

  test('agentsExited is asked once per poll, for the panes that could be read', async () => {
    screens.W1 = '$ ls\nfile\n$ ';
    delete screens.W2;
    const asked: string[][] = [];
    const m = new WorkerMonitor({ store, log, readScreens: fakeReads, agentsExited: async (ids: string[]) => { asked.push(ids); return new Set(['W1']); } }, {});
    await m.poll(); await m.poll();
    expect(asked).toEqual([['W1'], ['W1']]);
    expect(names()).toEqual(['worker.attention:exited']);
  });

  test('a pane that fails to read doesn\'t affect the others, and events keep session order', async () => {
    const m = monitor();
    delete screens.W1; // reads as an error
    screens.W2 = approvalScreen;
    await m.poll(); await m.poll();
    expect(log.entries('team').map(e => e.data.label)).toEqual(['web']);
    screens.W1 = approvalScreen;
    screens.W2 = approvalScreen.replace('git push origin feature', 'rm -rf build').replace('Running the build', 'Cleaning up');
    await m.poll(); await m.poll();
    expect(log.entries('team').slice(1).map(e => `${e.data.label}:${e.name}`)).toEqual([
      'api:worker.attention', 'web:worker.attention',
    ]);
  });

  test('a read that rejects as a whole writes nothing and is retried on the next poll', async () => {
    let fail = true;
    screens.W1 = approvalScreen;
    const m = new WorkerMonitor({ store, log, readScreens: async ids => { if (fail) throw new Error('iTerm not running'); return fakeReads(ids); } }, {});
    await m.poll(); await m.poll();
    expect(names()).toEqual([]);
    fail = false;
    await m.poll(); await m.poll();
    expect(names()).toEqual(['worker.attention:approval']);
  });

  test('a restarted monitor neither repeats old events nor misses a change made while it was down', async () => {
    screens.W1 = approvalScreen;
    let m = monitor();
    await m.poll(); await m.poll();
    expect(names()).toEqual(['worker.attention:approval']);
    m = monitor(); // restart
    await m.poll(); await m.poll();
    expect(names()).toHaveLength(1);
    screens.W1 = box(['more work'], { busy: true });
    await m.poll(); await m.poll(); // working clears it
    screens.W1 = approvalScreen.replace('git push origin feature', 'rm -rf build');
    m = monitor();
    await m.poll(); await m.poll();
    expect(names()).toEqual(['worker.attention:approval', 'worker.attention:approval']);
    expect(log.entries('team')[1].data.reason).toMatch(/rm -rf build/);
  });

  test('approval prompts and unusable models are attention; unsent and starting never are', async () => {
    const m = monitor();
    screens.W1 = approvalScreen;
    screens.W2 = [
      '', '  ┃', '  ┃  the brief text', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(80), '  …/r  ctrl+p commands',
    ].join('\n'); // unsent brief, no reply: low confidence
    await m.poll(); await m.poll(); await m.poll();
    expect(names()).toEqual(['worker.attention:approval']);
    expect(log.entries('team')[0].data.reason).toMatch(/git push/);
    screens.W2 = screens.W2.replace('Claude Sonnet 5.5 Anthropic', 'claude-opus-5-5 (unavailable) anthropic');
    await m.poll(); await m.poll();
    expect(names()).toEqual(['worker.attention:approval', 'worker.attention:model-unavailable']);
  });

  test('an agent that stops working with its task still open is reported after stoppedMs', async () => {
    let t = 0;
    store.addMember('team', { sessionId: 'W1', label: 'api', kind: 'agent' });
    const open = [{ id: 'T-1', status: { state: 'TASK_STATE_WORKING', timestamp: 'x' }, metadata: { [TEAM_EXTENSION_URI]: { to: 'api', toSessionId: 'W1' } } }];
    const m = monitor({ stoppedMs: 1_000, now: () => t, tasks: { list: () => open, update: () => undefined } as unknown as MonitorDeps['tasks'] });
    await m.poll(); await m.poll(); // W1 working
    screens.W1 = box(['I made the change.']);
    await m.poll(); await m.poll();
    t = 2_000;
    await m.poll();
    expect(names()).toEqual(['worker.attention:stopped']);
    expect(log.entries('team')[0].data.reason).toMatch(/task is still open/);
  });

  test('an agent that stops working with no open task is not news', async () => {
    let t = 0;
    const m = monitor({ stoppedMs: 1_000, now: () => t });
    await m.poll(); await m.poll();
    screens.W1 = box(['I made the change.']);
    await m.poll(); await m.poll();
    t = 5_000;
    await m.poll();
    expect(names()).toEqual([]);
  });

  test('an agent that has exited (a shell runs in its pane) is attention once, and again after it came back and quit again', async () => {
    let exited = false;
    screens.W1 = '$ ls\nfile\n$ ';
    const m = monitor({ agentsExited: async ids => new Set(ids.filter(id => id === 'W1' && exited)) });
    await m.poll(); await m.poll();
    expect(names()).toEqual([]);
    exited = true;
    await m.poll();
    expect(names()).toEqual([]); // seen once: not confirmed yet
    await m.poll(); await m.poll();
    expect(names()).toEqual(['worker.attention:exited']);
    expect(log.entries('team')[0].data).toMatchObject({ label: 'api', sessionId: 'W1', state: 'exited', confidence: 'confirmed' });
    expect(log.entries('team')[0].data.reason).toMatch(/relaunch_agent/);
    exited = false;
    screens.W1 = box(['Hi, on it.']);
    await m.poll(); await m.poll();
    exited = true;
    screens.W1 = '$ ';
    await m.poll(); await m.poll();
    expect(names()).toEqual(['worker.attention:exited', 'worker.attention:exited']);
  });
});

describe('events/stream', () => {
  const run = (hub: EventHub, params: Json) => {
    const got: Json[] = [];
    const ac = new AbortController();
    const done = serveStream(hub, params, { id: 7, signal: ac.signal, notify: async (n: Json) => { got.push(n); } });
    return { got, stop: () => { ac.abort(); return done; } };
  };

  test('lists push-only event types', () => {
    expect(eventTypeList().map(t => [t.name, t.delivery])).toEqual([['worker.attention', ['push']], ['task.updated', ['push']]]);
  });

  test('task.updated has a payload schema for TaskEventData and takes projectId and labels', () => {
    const t = eventTypeList().find(e => e.name === 'task.updated') as Json;
    expect(Object.keys(t.inputSchema.properties)).toEqual(['projectId', 'labels', 'states', 'forOrchestrator', 'withMessage']);
    expect(Object.keys(t.payloadSchema.properties)).toEqual(['projectId', 'taskId', 'contextId', 'status', 'from', 'to', 'by', 'summary', 'artifacts', 'stalled', 'prompt']);
    expect(t.payloadSchema.required).toEqual(['projectId', 'taskId', 'contextId', 'status', 'from', 'to', 'by']);
    expect(t.payloadSchema.properties.status.properties.state.enum).toContain('TASK_STATE_WORKING');
    const attention = (eventTypeList().find(e => e.name === 'worker.attention') as Json).payloadSchema.properties;
    expect(attention.kind.enum).toEqual(['approval', 'model-unavailable', 'exited', 'stopped', 'stalled', 'unread', 'retired', 'retire-blocked']);
    expect(attention).not.toHaveProperty('status');
  });

  test('task.updated events match labels against the task\'s from or to, and carry a cursor', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    const task = (taskId: string, from: string, to: string) => ({ projectId: 'team', taskId, contextId: 'c', status: { state: 'TASK_STATE_SUBMITTED', timestamp: '2026-12-05T10:00:00.000Z' }, from, to, by: from });
    const s = run(hub, { name: 'task.updated', arguments: { projectId: 'team', labels: ['api'] }, cursor: null });
    await until(() => s.got.length >= 1);
    log.append('team', 'task.updated', task('T-1', 'orchestrator', 'api')); // to
    log.append('team', 'task.updated', task('T-2', 'web', 'orchestrator')); // neither
    log.append('team', 'worker.attention', { label: 'api', kind: 'approval' }); // other type
    log.append('team', 'task.updated', task('T-3', 'api', 'orchestrator')); // from
    await until(() => s.got.filter(n => n.method === 'notifications/events/event').length >= 2);
    await s.stop();
    const ev = s.got.filter(n => n.method === 'notifications/events/event');
    expect(ev.map(n => [n.params.eventId, n.params.data.taskId])).toEqual([['team:1', 'T-1'], ['team:4', 'T-3']]);
    expect(decodeCursor(ev[1].params.cursor)).toEqual({ team: 4 });

    // Without labels every task event of the project; resuming from a cursor replays what was missed.
    log.append('team', 'task.updated', task('T-4', 'web', 'orchestrator'));
    const r = run(hub, { name: 'task.updated', arguments: { projectId: 'team' }, cursor: ev[1].params.cursor });
    await until(() => r.got.length >= 2);
    await r.stop();
    expect(r.got[1].params).toMatchObject({ name: 'task.updated', eventId: 'team:5', data: { taskId: 'T-4' } });
  });

  test('task.updated can be narrowed to states and to changes with a message; stalled always passes', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    const change = (taskId: string, state: string, extra: Json = {}) => ({ projectId: 'team', taskId, contextId: 'c', status: { state, timestamp: '2026-12-05T10:00:00.000Z' }, from: 'orchestrator', to: 'api', by: 'api', ...extra });
    const feed = () => {
      log.append('team', 'task.updated', change('T-1', 'TASK_STATE_WORKING'));
      log.append('team', 'task.updated', change('T-2', 'TASK_STATE_WORKING', { summary: 'opened PR' }));
      log.append('team', 'task.updated', change('T-3', 'TASK_STATE_COMPLETED', { summary: 'done' }));
      log.append('team', 'task.updated', change('T-4', 'TASK_STATE_INPUT_REQUIRED'));
      log.append('team', 'task.updated', change('T-5', 'TASK_STATE_WORKING', { stalled: true }));
      log.append('team', 'task.updated', change('T-6', 'TASK_STATE_COMPLETED', { summary: 'last' }));
    };
    const taskIds = async (args: Json, expected: number) => {
      const s = run(hub, { name: 'task.updated', arguments: { projectId: 'team', ...args }, cursor: null });
      await until(() => s.got.length >= 1);
      feed();
      await until(() => s.got.filter(n => n.method === 'notifications/events/event').length >= expected);
      await new Promise(r => setTimeout(r, 60));
      await s.stop();
      return s.got.filter(n => n.method === 'notifications/events/event').map(n => n.params.data.taskId);
    };
    expect(await taskIds({}, 6)).toEqual(['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6']);
    expect(await taskIds({ states: ['input-required', 'completed'] }, 4)).toEqual(['T-3', 'T-4', 'T-5', 'T-6']);
    expect(await taskIds({ withMessage: true }, 4)).toEqual(['T-2', 'T-3', 'T-5', 'T-6']);
    expect(await taskIds({ states: ['TASK_STATE_COMPLETED'], withMessage: true }, 3)).toEqual(['T-3', 'T-5', 'T-6']);
  });

  test('a worker\'s message to the orchestrator (a new, submitted task) is delivered without states, and dropped by an action-state filter', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    const msg = { projectId: 'team', taskId: 'T-9', contextId: 'c', status: { state: 'TASK_STATE_SUBMITTED', timestamp: '2026-12-05T10:00:00.000Z' }, from: 'api', to: 'orchestrator', by: 'api', summary: 'blocked on the schema' };
    const ids = async (args: Json, expected: number) => {
      const s = run(hub, { name: 'task.updated', arguments: { projectId: 'team', ...args }, cursor: null });
      await until(() => s.got.length >= 1);
      log.append('team', 'task.updated', msg);
      await until(() => s.got.filter(n => n.method === 'notifications/events/event').length >= expected);
      await new Promise(r => setTimeout(r, 60));
      await s.stop();
      return s.got.filter(n => n.method === 'notifications/events/event').map(n => n.params.data.taskId);
    };
    expect(await ids({}, 1)).toEqual(['T-9']);
    expect(await ids({ states: ['input-required', 'completed', 'failed'] }, 0)).toEqual([]);
  });

  test('forOrchestrator delivers only what the orchestrator must act on, and every event carries a prompt', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    const change = (taskId: string, state: string, extra: Json = {}) => ({ projectId: 'team', taskId, contextId: 'c', status: { state, timestamp: '2026-12-05T10:00:00.000Z' }, from: 'orchestrator', to: 'api', by: 'api', ...extra });
    const s = run(hub, { name: 'task.updated', arguments: { projectId: 'team', forOrchestrator: true }, cursor: null });
    await until(() => s.got.length >= 1);
    log.append('team', 'task.updated', change('T-1', 'TASK_STATE_WORKING')); // a ping
    log.append('team', 'task.updated', change('T-2', 'TASK_STATE_SUBMITTED', { from: 'api', to: 'web' })); // between workers
    log.append('team', 'task.updated', change('T-3', 'TASK_STATE_COMPLETED', { summary: 'done' }));
    log.append('team', 'task.updated', change('T-4', 'TASK_STATE_COMPLETED', { by: 'orchestrator' })); // its own change
    log.append('team', 'task.updated', change('T-5', 'TASK_STATE_SUBMITTED', { from: 'api', to: 'orchestrator', summary: 'blocked on the schema' }));
    log.append('team', 'task.updated', change('T-6', 'TASK_STATE_WORKING', { stalled: true }));
    log.append('team', 'task.updated', change('T-7', 'TASK_STATE_REJECTED'));
    await until(() => s.got.filter(n => n.method === 'notifications/events/event').length >= 4);
    await new Promise(r => setTimeout(r, 60));
    await s.stop();
    const ev = s.got.filter(n => n.method === 'notifications/events/event');
    expect(ev.map(n => n.params.data.taskId)).toEqual(['T-3', 'T-5', 'T-6', 'T-7']);
    expect(ev.map(n => n.params.data.prompt)).toEqual([
      '[iterm-mcp task] T-3 orchestrator → api: completed\ndone\ntask_get for the result, then task_send the next task or offer to close the worker.',
      '[iterm-mcp task] T-5 api → orchestrator: submitted\nblocked on the schema\ntask_get, answer it, then close it with task_update (state: completed, message: the answer).',
      '[iterm-mcp task] T-6 orchestrator → api: working (stalled)\nwait_for_sessions for a prompt or crash, then task_reply to ask where it is; report it if still stalled.',
      '[iterm-mcp task] T-7 orchestrator → api: rejected\ntask_get for the reason, then task_send again or report to the user.',
    ]);
    expect(log.entries('team')[2].data).not.toHaveProperty('prompt');
  });

  test('worker.attention events carry a prompt with the label, pane, kind and reason, with or without forOrchestrator', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    const attention = async (args: Json) => {
      const s = run(hub, { name: 'worker.attention', arguments: { projectId: 'team', ...args }, cursor: null });
      await until(() => s.got.length >= 1);
      log.append('team', 'worker.attention', { projectId: 'team', label: 'api', sessionId: 'W1', kind: 'approval', state: 'approval', reason: 'Permission required', confidence: 'confirmed' });
      log.append('team', 'worker.attention', { projectId: 'team', label: 'web', sessionId: 'W2', kind: 'exited', state: 'shell', confidence: 'confirmed' });
      await until(() => s.got.filter(n => n.method === 'notifications/events/event').length >= 2);
      await s.stop();
      return s.got.filter(n => n.method === 'notifications/events/event').map(n => n.params.data.prompt);
    };
    const expected = [
      '[iterm-mcp attention] api (team, pane W1): approval\nPermission required\nTell the user which pane and what it asks; never answer it yourself.',
      '[iterm-mcp attention] web (team, pane W2): exited\nrelaunch_agent, then task_send the work again.',
    ];
    expect(await attention({})).toEqual(expected);
    expect(await attention({ forOrchestrator: true })).toEqual(expected);
  });

  test('forOrchestrator combines with labels and states', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    const change = (taskId: string, state: string, to: string) => ({ projectId: 'team', taskId, contextId: 'c', status: { state, timestamp: '2026-12-05T10:00:00.000Z' }, from: 'orchestrator', to, by: 'api' });
    const s = run(hub, { name: 'task.updated', arguments: { projectId: 'team', forOrchestrator: true, labels: ['api'], states: ['completed'] }, cursor: null });
    await until(() => s.got.length >= 1);
    log.append('team', 'task.updated', change('T-1', 'TASK_STATE_COMPLETED', 'api'));
    log.append('team', 'task.updated', change('T-2', 'TASK_STATE_COMPLETED', 'web')); // other label
    log.append('team', 'task.updated', change('T-3', 'TASK_STATE_FAILED', 'api')); // not in states
    await until(() => s.got.filter(n => n.method === 'notifications/events/event').length >= 1);
    await new Promise(r => setTimeout(r, 60));
    await s.stop();
    expect(s.got.filter(n => n.method === 'notifications/events/event').map(n => n.params.data.taskId)).toEqual(['T-1']);
  });

  test('an unknown state in states is rejected', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    await expect(serveStream(hub, { name: 'task.updated', arguments: { projectId: 'team', states: ['done'] }, cursor: null }, { id: 7, signal: new AbortController().signal, notify: async () => {} })).rejects.toThrow();
  });

  test('confirms, delivers matching events with a cursor each, and resumes from that cursor', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    log.append('team', 'worker.attention', { label: 'old', kind: 'approval' }); // before the subscription: not replayed
    const s = run(hub, { name: 'worker.attention', arguments: { projectId: 'team' }, cursor: null });
    await until(() => s.got.length >= 1);
    expect(s.got[0]).toMatchObject({ method: 'notifications/events/active', params: { truncated: false, heartbeatMs: 30_000, _meta: { 'io.modelcontextprotocol/subscriptionId': 7 } } });
    log.append('team', 'task.updated', { label: 'api', kind: 'approval' }); // other type
    log.append('team', 'worker.attention', { label: 'api', kind: 'approval' });
    await until(() => s.got.length >= 2);
    await s.stop();
    const ev = s.got.filter(n => n.method === 'notifications/events/event');
    expect(ev.map(n => n.params.eventId)).toEqual(['team:3']);
    expect(ev[0].params).toMatchObject({ name: 'worker.attention', data: { label: 'api' }, _meta: { 'io.modelcontextprotocol/subscriptionId': 7 } });
    expect(decodeCursor(ev[0].params.cursor)).toEqual({ team: 3 });
    expect(hub.streams).toBe(0);

    // Events written while nobody was subscribed arrive on resume.
    log.append('team', 'worker.attention', { label: 'web', kind: 'approval' });
    const r = run(hub, { name: 'worker.attention', arguments: { projectId: 'team' }, cursor: ev[0].params.cursor });
    await until(() => r.got.length >= 2);
    await r.stop();
    expect(r.got[0].params.truncated).toBe(false);
    expect(r.got[1].params).toMatchObject({ eventId: 'team:4', data: { label: 'web' } });
  });

  test('unknown names and projects are rejected; a foreign cursor starts from now with truncated', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    await expect(run(hub, { name: 'nope' }).stop()).rejects.toMatchObject({ code: -32023 });
    await expect(run(hub, { name: 'worker.attention', arguments: { projectId: 'ghost' } }).stop()).rejects.toMatchObject({ code: -32602 });
    const s = run(hub, { name: 'worker.attention', cursor: 'garbage' });
    await until(() => s.got.length >= 1);
    await s.stop();
    expect(s.got[0].params.truncated).toBe(true);
  });

  test('a stream without a projectId reads the project list every projectsMs, not every tick', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 5, projectsMs: 150 });
    let lists = 0;
    const realList = store.list.bind(store);
    store.list = () => { lists++; return realList(); };
    const s = run(hub, { name: 'worker.attention' });
    await until(() => s.got.length >= 1);
    await new Promise(r => setTimeout(r, 100));
    expect(lists).toBe(1);
    // A project created later is picked up once the list is refreshed, with all its events.
    store.create({ name: 'Late' });
    log.append('late', 'worker.attention', { label: 'x', kind: 'approval' });
    await until(() => s.got.some(n => n.method === 'notifications/events/event'));
    await s.stop();
    expect(s.got.find(n => n.method === 'notifications/events/event')!.params.eventId).toBe('late:1');
    expect(lists).toBeLessThan(10);
  });

  test('heartbeats carry the cursor, which moves past events of other types', async () => {
    const hub = new EventHub({ store, log }, { tailMs: 10 });
    const s = run(hub, { name: 'worker.attention', arguments: { projectId: 'team' }, heartbeatMs: 1 }); // clamped to 5 s
    await until(() => s.got.length >= 1);
    expect(s.got[0].params.heartbeatMs).toBe(5_000);
    // Jump the clock past the 5 s heartbeat instead of waiting for it.
    const realNow = Date.now.bind(Date);
    const skewed = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 6_000);
    log.append('team', 'task.updated', { projectId: 'team' });
    try {
      await until(() => s.got.some(n => n.method === 'notifications/events/heartbeat'));
    } finally {
      skewed.mockRestore();
    }
    await s.stop();
    const hb = s.got.find(n => n.method === 'notifications/events/heartbeat');
    expect(decodeCursor(hb!.params.cursor)).toEqual({ team: 1 });
  });
});
