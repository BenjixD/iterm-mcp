// @ts-nocheck
import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../src/ProjectStore.js';
import SessionIO, { resetWaitMemory } from '../../src/SessionIO.js';
import ModelSwitcher, { cancelScheduledSwitch, cancelScheduledSwitches, scheduledSwitches } from '../../src/ModelSwitcher.js';

const done = readFileSync(new URL('../fixtures/opencode-done-narrow.txt', import.meta.url), 'utf8');
const claude = (body, busy = false) => [...body, '─'.repeat(74), '❯ ', '─'.repeat(74), busy ? '  esc to interrupt' : '  ? for shortcuts'].join('\n');
const working = done.replace('ctrl+p commands', 'esc interrupt  ctrl+p commands').replace('  …/iterm-mcp', '   ⬝■■■⬝ esc interrupt');

let home, store;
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

const available = async () => ['google/gemini-3.8-flash', 'openrouter/anthropic/claude-sonnet-5', 'openrouter/anthropic/claude-sonnet-5.5'];

describe('set_agent_model', () => {
  test('opencode: checks the model against the directory, then switches through the API', async () => {
    const switched = [];
    let current = { id: 'claude-opus-5-5', providerID: 'anthropic' };
    const io = new SessionIO(async () => done);
    const ms = new ModelSwitcher(store, io, {
      listModels: available,
      switchModel: async (id, model) => { switched.push([id, model]); current = model; },
      getSession: async () => ({ model: current, directory: '/repo' }),
    });
    await expect(ms.setModel({ sessionId: 'OC', model: 'anthropic/claude-haiku-5-5' })).rejects.toThrow(/not available to opencode in \/repo.*Pick one of: openrouter\/anthropic\/claude-sonnet-5, /);
    const r = await ms.setModel({ sessionId: 'OC', model: 'anthropic/claude-sonnet-5-5' });
    expect(r).toMatchObject({ ui: 'opencode', label: 'proxy', model: 'openrouter/anthropic/claude-sonnet-5.5' });
    expect(r.warning).toMatch(/another provider/);
    expect(switched).toEqual([['ses_1', { providerID: 'openrouter', id: 'anthropic/claude-sonnet-5.5' }]]);
  });

  test('claude: types /model when idle, refuses while working', async () => {
    let screen = claude(['⏺ Done.'], true);
    const typed = [];
    const io = new SessionIO(async (script) => { if (script.includes('write text "')) typed.push(script.match(/write text "([^"]*)"/)[1]); return script.includes('return contents') ? screen : ''; });
    const ms = new ModelSwitcher(store, io);
    await expect(ms.setModel({ sessionId: 'CL', model: 'claude-sonnet-5-5' })).rejects.toThrow(/is working/);
    screen = claude(['⏺ Done.']);
    const r = await ms.setModel({ sessionId: 'CL', model: 'anthropic/claude-sonnet-5-5' });
    expect(r).toMatchObject({ ui: 'claude', model: 'claude-sonnet-5-5' });
    expect(typed).toEqual(['/model claude-sonnet-5-5']);
  });

  test('after-status waits for a new STATUS line, then switches', async () => {
    let screen = working;
    const switched = [];
    const io = new SessionIO(async () => screen);
    const ms = new ModelSwitcher(store, io, {
      listModels: async () => [],
      switchModel: async (id, model) => { switched.push(model.id); },
      getSession: async () => ({}),
    }, { pollMs: 10 });
    const r = await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-status' });
    expect(r.scheduled).toBe(true);
    expect(scheduledSwitches()).toMatchObject([{ sessionId: 'OC', label: 'proxy', model: 'google/gemini-3.8-flash' }]);
    await new Promise(r => setTimeout(r, 60));
    expect(switched).toEqual([]);
    screen = done; // STATUS: done — said hi
    for (let i = 0; i < 50 && !switched.length; i++) await new Promise(r => setTimeout(r, 10));
    expect(switched).toEqual(['gemini-3.8-flash']);
    expect(scheduledSwitches()).toEqual([]);
  });

  test('a pending switch can be cancelled by pane: nothing is switched, and it is gone from the list', async () => {
    let screen = working;
    const switched = [];
    const io = new SessionIO(async () => screen);
    const ms = new ModelSwitcher(store, io, {
      listModels: async () => [],
      switchModel: async (id, model) => { switched.push(model.id); },
      getSession: async () => ({}),
    }, { pollMs: 10 });
    await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-status' });
    expect(cancelScheduledSwitch('CL')).toBeUndefined();
    expect(scheduledSwitches()).toHaveLength(1);
    expect(cancelScheduledSwitch('OC')).toMatchObject({ sessionId: 'OC', label: 'proxy', model: 'google/gemini-3.8-flash' });
    expect(scheduledSwitches()).toEqual([]);
    expect(cancelScheduledSwitch('OC')).toBeUndefined();
    screen = done;
    await new Promise(r => setTimeout(r, 80));
    expect(switched).toEqual([]);
  });

  test('cancelling while the pane is being read still stops the switch', async () => {
    let screen = working;
    const switched = [];
    let release;
    let gate = Promise.resolve();
    const io = new SessionIO(async () => { const seen = screen; await gate; return seen; });
    const ms = new ModelSwitcher(store, io, {
      listModels: async () => [],
      switchModel: async (id, model) => { switched.push(model.id); },
      getSession: async () => ({}),
    }, { pollMs: 10 });
    await ms.setModel({ sessionId: 'OC', model: 'google/gemini-3.8-flash', when: 'after-status' });
    await new Promise(r => setTimeout(r, 40)); // the poller sees it work
    screen = done;
    gate = new Promise(r => { release = r; });
    await new Promise(r => setTimeout(r, 40)); // and is now waiting inside a read that shows the STATUS line
    cancelScheduledSwitch('OC');
    release();
    await new Promise(r => setTimeout(r, 60));
    expect(switched).toEqual([]);
  });
});
