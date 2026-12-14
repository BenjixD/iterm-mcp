import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeIterm } from '../../helpers/fakeIterm.js';

// The handlers build their own SessionManager, which runs scripts with defaultRunner: swap in a fake iTerm.
const iterm = new FakeIterm();
const actual = await import('../../../src/terminal/applescript.js');
jest.unstable_mockModule('../../../src/terminal/applescript.js', () => ({ ...actual, defaultRunner: (script: string) => iterm.run(script) }));
const { runTool } = await import('../../../src/mcp/handlers/index.js');
const { listTools } = await import('../../../src/mcp/toolSchemas.js');

const home = mkdtempSync(join(tmpdir(), 'iterm-mcp-windowtools-'));
const saved = { home: process.env.ITERM_MCP_HOME, pane: process.env.ITERM_SESSION_ID };

beforeAll(() => {
  process.env.ITERM_MCP_HOME = home;
  delete process.env.ITERM_SESSION_ID;
});
afterAll(() => {
  if (saved.home === undefined) delete process.env.ITERM_MCP_HOME;
  else process.env.ITERM_MCP_HOME = saved.home;
  if (saved.pane !== undefined) process.env.ITERM_SESSION_ID = saved.pane;
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  iterm.panes = [];
  iterm.scripts = [];
  iterm.stuck = false;
});

const run = async (name: string, args: Record<string, unknown>) => {
  const result = await runTool(name, args);
  return (result.content[0] as { text: string }).text;
};

describe('create_window', () => {
  test('opens a window and reports its ids', async () => {
    const reply = JSON.parse(await run('create_window', {}));
    expect(iterm.pane(reply.sessionId)?.windowId).toBe(reply.windowId);
    expect(reply).not.toHaveProperty('group');
  });

  test('with a group, the pane joins it', async () => {
    const reply = JSON.parse(await run('create_window', { group: 'proj' }));
    expect(reply.group).toBe('proj');
    expect(iterm.pane(reply.sessionId)?.group).toBe('proj');
  });

  test('a bad group opens nothing', async () => {
    await expect(run('create_window', { group: 'a\nb' })).rejects.toThrow('group must be');
    expect(iterm.scripts).toEqual([]);
  });
});

describe('close_window', () => {
  test('closes a window by id with its panes', async () => {
    const { windowId, sessionId } = JSON.parse(await run('create_window', {}));
    const reply = JSON.parse(await run('close_window', { windowId }));
    expect(reply).toEqual({ windows: [windowId], sessions: [sessionId] });
    expect(iterm.panes).toEqual([]);
  });

  test('closes a group: its window, and only its panes in a shared one', async () => {
    const mine = iterm.addPane('7');
    const { windowId } = JSON.parse(await run('create_window', { group: 'proj' }));
    const shared = iterm.addPane('7', { group: 'proj' });
    const reply = JSON.parse(await run('close_window', { group: 'proj' }));
    expect(reply).toMatchObject({ group: 'proj', windows: [windowId], sharedWindows: ['7'] });
    expect(iterm.panes.map(p => p.sessionId)).toEqual([mine.sessionId]);
    expect(iterm.pane(shared.sessionId)).toBeUndefined();
  });

  test('wants a windowId or a group, one of them', async () => {
    await expect(run('close_window', {})).rejects.toThrow('Pass windowId or group, not both');
    await expect(run('close_window', { windowId: '1', group: 'g' })).rejects.toThrow('Pass windowId or group, not both');
    expect(iterm.scripts).toEqual([]);
  });

  test('a window id that is not a number is refused', async () => {
    await expect(run('close_window', { windowId: '1; quit' })).rejects.toThrow('Invalid window id');
  });
});

describe('create_session and list_sessions with a group', () => {
  test('create_session puts the new pane in the group', async () => {
    iterm.addPane('7');
    await run('create_session', { location: 'window', group: 'proj' });
    expect(iterm.inGroup('proj')).toHaveLength(1);
  });

  test('create_session checks the group before opening anything', async () => {
    await expect(run('create_session', { location: 'window', group: 'a\tb' })).rejects.toThrow('group must be');
    expect(iterm.scripts).toEqual([]);
  });

  test('list_sessions with a group lists only its panes, with the group shown', async () => {
    iterm.addPane('7');
    const inGroup = iterm.addPane('8', { group: 'proj' });
    const rows = JSON.parse(await run('list_sessions', { group: 'proj' }));
    expect(rows).toEqual([expect.objectContaining({ sessionId: inGroup.sessionId, group: 'proj' })]);
    const all = JSON.parse(await run('list_sessions', {}));
    expect(all).toHaveLength(2);
    expect(all[1]).not.toHaveProperty('group');
  });
});

describe('tool list', () => {
  test('lists create_window and close_window by default', async () => {
    const names = (await listTools()).tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(['create_window', 'close_window']));
  });
});
