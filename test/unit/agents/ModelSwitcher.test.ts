import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import SessionIO, { resetWaitMemory } from '../../../src/terminal/SessionIO.js';
import ModelSwitcher, { type ModelSwitchDeps, cancelScheduledSwitch, cancelScheduledSwitches, scheduledSwitches } from '../../../src/agents/ModelSwitcher.js';

const done = readFileSync(new URL('../../fixtures/opencode-done-narrow.txt', import.meta.url), 'utf8');
const claude = (body: string[], busy = false) => [...body, '─'.repeat(74), '❯ ', '─'.repeat(74), busy ? '  esc to interrupt' : '  ? for shortcuts'].join('\n');
const working = done.replace('ctrl+p commands', 'esc interrupt  ctrl+p commands').replace('  …/iterm-mcp', '   ⬝■■■⬝ esc interrupt');

let home: string;
let store: ProjectStore;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-ms-'));
  store = new ProjectStore(home);
  store.create({ name: 'Team' });
  store.addSession('team', { sessionId: 'OC', label: 'proxy', kind: 'agent', workingDirectory: '/repo', agentSessionId: 'ses_1' });
  store.addSession('team', { sessionId: 'CL', label: 'docs', kind: 'agent', workingDirectory: '/repo' });
  resetWaitMemory();
  delete process.env.ITERM_SESSION_ID;
});
afterEach(() => { cancelScheduledSwitches(); rmSync(home, { recursive: true, force: true }); });

const noTasks = () => { throw new Error('this test does not use tasks'); };
const available = async () => ['google/gemini-3.8-flash', 'openrouter/anthropic/claude-sonnet-5', 'openrouter/anthropic/claude-sonnet-5.5'];

describe('set_agent_model', () => {
  test('opencode: checks the model against the directory, then switches through the API', async () => {
    const switched: unknown[] = [];
    let current = { id: 'claude-opus-5-5', providerID: 'anthropic' };
    const io = new SessionIO(async () => done);
    const ms = new ModelSwitcher(store, io, {
      listModels: available,
      switchModel: async (id, model) => { switched.push([id, model]); current = model; },
      getSession: async () => ({ model: current, directory: '/repo' }),
      tasks: noTasks,
    });
    await expect(ms.setModel({ sessionId: 'OC', model: 'anthropic/claude-haiku-5-5' })).rejects.toThrow(/not available to opencode in \/repo.*Pick one of: openrouter\/anthropic\/claude-sonnet-5, /);
    const r = await ms.setModel({ sessionId: 'OC', model: 'anthropic/claude-sonnet-5-5' });
    expect(r).toMatchObject({ ui: 'opencode', label: 'proxy', model: 'openrouter/anthropic/claude-sonnet-5.5' });
    expect(r.warning).toMatch(/another provider/);
    expect(switched).toEqual([['ses_1', { providerID: 'openrouter', id: 'anthropic/claude-sonnet-5.5' }]]);
  });

  test('claude: types /model when idle, refuses while working', async () => {
    let screen = claude(['⏺ Done.'], true);
    const typed: string[] = [];
    const io = new SessionIO(async (script: string) => { if (script.includes('write text "')) typed.push(script.match(/write text "([^"]*)"/)![1]); return script.includes('return contents') ? screen : ''; });
    const ms = new ModelSwitcher(store, io, { tasks: noTasks });
    await expect(ms.setModel({ sessionId: 'CL', model: 'claude-sonnet-5-5' })).rejects.toThrow(/is working/);
    screen = claude(['⏺ Done.']);
    const r = await ms.setModel({ sessionId: 'CL', model: 'anthropic/claude-sonnet-5-5' });
    expect(r).toMatchObject({ ui: 'claude', model: 'claude-sonnet-5-5' });
    expect(typed).toEqual(['/model claude-sonnet-5-5']);
  });

  /** The task tools as a worker's tasks in the daemon: `tasks` maps id -> { to, state }. */
  type FakeTasks = Record<string, { to: string; state: string }>;
  const fakeTasks = (tasks: FakeTasks) => {
    const calls: Array<[string, Record<string, string>]> = [];
    const api = {
      call: async (name: string, args: Record<string, string>) => {
        calls.push([name, args]);
        if (name === 'task_list') return { tasks: Object.entries(tasks).filter(([, t]) => t.to === args.to && t.state === args.state).map(([id]) => ({ id })) };
        if (name === 'task_get') return { id: args.taskId, state: tasks[args.taskId].state };
        throw new Error(`unexpected ${name}`);
      },
    };
    return { api, calls };
  };
  const wire = (tasks: FakeTasks, extra: Partial<ModelSwitchDeps> = {}) => {
    const switched: string[] = [];
    const fake = fakeTasks(tasks);
    let reads = 0;
    const io = new SessionIO(async (script: string) => { if (script.includes('return contents')) reads++; return done; });
    const ms = new ModelSwitcher(store, io, {
      listModels: async () => [],
      switchModel: async (id, model) => { switched.push(model.id); },
      getSession: async () => ({}),
      tasks: () => fake.api,
      ...extra,
    }, { pollMs: 10 });
    return { ms, switched, fake, reads: () => reads };
  };
  const until = async (f: () => unknown) => { for (let i = 0; i < 100 && !f(); i++) await new Promise(r => setTimeout(r, 10)); };

  test('after-task waits for the worker\'s open task to finish, reading it from the daemon, then switches', async () => {
    const tasks = { 'T-1': { to: 'proxy', state: 'working' }, 'T-2': { to: 'docs', state: 'working' } };
    const { ms, switched, fake, reads } = wire(tasks);
    const r = await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-task' });
    expect(r.scheduled).toBe(true);
    expect(scheduledSwitches()).toMatchObject([{ sessionId: 'OC', label: 'proxy', model: 'google/gemini-3.8-flash', taskIds: ['T-1'] }]);
    expect(fake.calls.slice(0, 2)).toEqual([['task_list', { projectId: 'team', to: 'proxy', state: 'submitted' }], ['task_list', { projectId: 'team', to: 'proxy', state: 'working' }]]);
    const screenReads = reads();
    await new Promise(r => setTimeout(r, 60));
    expect(switched).toEqual([]);
    tasks['T-2'].state = 'completed'; // someone else's task does not count
    await new Promise(r => setTimeout(r, 30));
    expect(switched).toEqual([]);
    tasks['T-1'].state = 'completed';
    await until(() => switched.length);
    expect(switched).toEqual(['gemini-3.8-flash']);
    expect(fake.calls.some(([name, args]) => name === 'task_get' && args.taskId === 'T-1')).toBe(true);
    expect(reads()).toBe(screenReads);
    expect(scheduledSwitches()).toEqual([]);
  });

  test.each(['input-required', 'failed', 'canceled', 'rejected', 'auth-required'])('after-task switches when the task is %s', async (state) => {
    const tasks = { 'T-1': { to: 'proxy', state: 'submitted' } };
    const { ms, switched } = wire(tasks);
    await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-task' });
    tasks['T-1'].state = state;
    await until(() => switched.length);
    expect(switched).toEqual(['gemini-3.8-flash']);
  });

  test('after-task with no open task switches at once', async () => {
    const { ms, switched } = wire({ 'T-1': { to: 'proxy', state: 'completed' } });
    const r = await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-task' });
    expect(r.scheduled).toBeUndefined();
    expect(switched).toEqual(['gemini-3.8-flash']);
    expect(scheduledSwitches()).toEqual([]);
  });

  test('after-task keeps waiting while the daemon cannot be asked', async () => {
    const tasks = { 'T-1': { to: 'proxy', state: 'working' } };
    let down = false;
    const fake = fakeTasks(tasks);
    const flaky = { call: async (name: string, args: Record<string, string>) => { if (down) throw new Error('Could not reach the A2A daemon'); return fake.api.call(name, args); } };
    const { ms, switched } = wire(tasks, { tasks: () => flaky });
    await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-task' });
    down = true;
    tasks['T-1'].state = 'completed';
    await new Promise(r => setTimeout(r, 60));
    expect(switched).toEqual([]);
    down = false;
    await until(() => switched.length);
    expect(switched).toEqual(['gemini-3.8-flash']);
  });

  test('cancelling a scheduled switch stops it', async () => {
    const tasks = { 'T-1': { to: 'proxy', state: 'working' } };
    const { ms, switched } = wire(tasks);
    await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-task' });
    cancelScheduledSwitches();
    tasks['T-1'].state = 'completed';
    await new Promise(r => setTimeout(r, 60));
    expect(switched).toEqual([]);
    expect(scheduledSwitches()).toEqual([]);
  });

  test('after-task needs a worker that is a member of a project', async () => {
    const io = new SessionIO(async (script) => (script.includes('return contents') ? claude(['⏺ Done.']) : ''));
    const ms = new ModelSwitcher(store, io, { tasks: () => fakeTasks({}).api });
    await expect(ms.setModel({ sessionId: 'LOOSE', model: 'claude-sonnet-5-5', when: 'after-task' })).rejects.toThrow(/not a member of a project/);
  });

  test('claude: after-task also waits until the pane is not working, then types /model', async () => {
    const tasks = { 'T-1': { to: 'docs', state: 'working' } };
    let screen = claude(['⏺ Done.'], true);
    const typed: string[] = [];
    const io = new SessionIO(async (script: string) => { if (script.includes('write text "')) typed.push(script.match(/write text "([^"]*)"/)![1]); return script.includes('return contents') ? screen : ''; });
    const ms = new ModelSwitcher(store, io, { tasks: () => fakeTasks(tasks).api }, { pollMs: 10 });
    const r = await ms.setModel({ sessionId: 'CL', model: 'claude-sonnet-5-5', when: 'after-task' });
    expect(r.scheduled).toBe(true);
    tasks['T-1'].state = 'completed';
    await new Promise(r => setTimeout(r, 60));
    expect(typed).toEqual([]); // the turn is still running
    screen = claude(['⏺ Done.']);
    await until(() => typed.length);
    expect(typed).toEqual(['/model claude-sonnet-5-5']);
  });

  test('a pending switch can be cancelled by pane: nothing is switched, and it is gone from the list', async () => {
    const tasks = { 'T-1': { to: 'proxy', state: 'working' } };
    const { ms, switched } = wire(tasks);
    await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-task' });
    expect(cancelScheduledSwitch('CL')).toBeUndefined();
    expect(scheduledSwitches()).toHaveLength(1);
    expect(cancelScheduledSwitch('OC')).toMatchObject({ sessionId: 'OC', label: 'proxy', model: 'google/gemini-3.8-flash' });
    expect(scheduledSwitches()).toEqual([]);
    expect(cancelScheduledSwitch('OC')).toBeUndefined();
    tasks['T-1'].state = 'completed';
    await new Promise(r => setTimeout(r, 80));
    expect(switched).toEqual([]);
  });

  test('cancelling while the daemon is being asked still stops the switch', async () => {
    const tasks = { 'T-1': { to: 'proxy', state: 'working' } };
    let release!: () => void;
    let gate = Promise.resolve();
    const fake = fakeTasks(tasks);
    const gated = { call: async (name: string, args: Record<string, string>) => { const out = await fake.api.call(name, args); await gate; return out; } };
    const { ms, switched } = wire(tasks, { tasks: () => gated });
    await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-task' });
    gate = new Promise(r => { release = r; });
    tasks['T-1'].state = 'completed';
    await new Promise(r => setTimeout(r, 40)); // the poller is now inside a read that shows the task finished
    cancelScheduledSwitch('OC');
    release();
    await new Promise(r => setTimeout(r, 60));
    expect(switched).toEqual([]);
  });
});
