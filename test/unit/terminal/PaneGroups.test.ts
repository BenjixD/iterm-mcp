import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import PaneGroups, { shellWord, validateGroup } from '../../../src/terminal/PaneGroups.js';
import SessionManager from '../../../src/terminal/SessionManager.js';
import { FakeIterm } from '../../helpers/fakeIterm.js';

let iterm: FakeIterm;
let groups: PaneGroups;
let home: string;
const savedHome = process.env.ITERM_MCP_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-groups-'));
  process.env.ITERM_MCP_HOME = home;
  delete process.env.ITERM_SESSION_ID;
  iterm = new FakeIterm();
  const manager = new SessionManager(iterm.run);
  manager.closeCheckMs = 0;
  manager.settlePollMs = 0;
  groups = new PaneGroups(manager);
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.ITERM_MCP_HOME;
  else process.env.ITERM_MCP_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe('validateGroup', () => {
  test('keeps a project name as it is', () => {
    expect(validateGroup(' Self-improve iterm-mcp ')).toBe('Self-improve iterm-mcp');
  });

  test.each(['', '   ', 'a\tb', 'a\nb', 'x'.repeat(101)])('rejects %j', group => {
    expect(() => validateGroup(group)).toThrow('group must be');
  });
});

describe('shellWord', () => {
  test('leaves safe words bare and quotes the rest', () => {
    expect(shellWord('opencode')).toBe('opencode');
    expect(shellWord('--session=ses_1')).toBe('--session=ses_1');
    expect(shellWord('coder 1')).toBe("'coder 1'");
    expect(shellWord("it's")).toBe(`'it'\\''s'`);
    expect(shellWord('')).toBe("''");
    expect(shellWord('$(rm -rf ~)')).toBe("'$(rm -rf ~)'");
  });
});

describe('PaneGroups.open', () => {
  test('with no pane in the group and no anchor, opens a window and tags the pane', async () => {
    const pane = await groups.open({ group: 'proj', title: 'coder-1', command: 'sleep 300' });
    expect(pane).toMatchObject({ layout: 'window', group: 'proj' });
    expect(iterm.pane(pane.sessionId)?.group).toBe('proj');
    expect(iterm.windowIds()).toEqual([pane.windowId]);
  });

  test.each(['orchestrator', 'Orchestrator', '  ORCHESTRATOR '])('no pane is opened for the orchestrator (title %j) unless it is spawned', async title => {
    await expect(groups.open({ group: 'proj', title, command: 'opencode --session ses_1' })).rejects.toThrow(/never opened for the orchestrator/);
    await expect(groups.open({ title, near: 'ABC-1' })).rejects.toThrow(/never opened for the orchestrator/);
    expect(iterm.windowIds()).toEqual([]);
    const pane = await groups.open({ group: 'proj', title, command: 'opencode --session ses_1', spawn: true });
    expect(iterm.pane(pane.sessionId)?.group).toBe('proj');
  });

  test('other titles, even ones that contain the word, are plain panes', async () => {
    for (const title of ['orchestrator-notes', 'coder-1', 'the orchestrator log']) {
      expect((await groups.open({ group: 'proj', title })).sessionId).toBeTruthy();
    }
  });

  test('types the title, the folder and the command into the pane', async () => {
    const pane = await groups.open({ group: 'proj', title: 'Developer: coder-1', cwd: '/tmp/my repo', command: 'opencode --session ses_1' });
    const typed = iterm.pane(pane.sessionId)!.typed;
    expect(typed).toHaveLength(1);
    expect(typed[0]).toContain("printf '\\\\033]0;%s\\\\007' 'Developer: coder-1'; cd '/tmp/my repo' && opencode --session ses_1");
  });

  test('without a command the title names the pane and nothing is typed', async () => {
    const pane = await groups.open({ group: 'proj', title: 'scratch' });
    expect(iterm.pane(pane.sessionId)).toMatchObject({ name: 'scratch', typed: [] });
  });

  test('a second pane joins the first one\'s tab, not a new window', async () => {
    const first = await groups.open({ group: 'proj' });
    const second = await groups.open({ group: 'proj' });
    expect(second.windowId).toBe(first.windowId);
    expect(second.layout).not.toBe('window');
    expect(iterm.inGroup('proj').map(p => p.sessionId).sort()).toEqual([first.sessionId, second.sessionId].sort());
    expect(iterm.windowIds()).toHaveLength(1);
  });

  test('another group gets its own window', async () => {
    const a = await groups.open({ group: 'a' });
    const b = await groups.open({ group: 'b' });
    expect(b.windowId).not.toBe(a.windowId);
  });

  test('layout "window" opens a new window even when the group has panes', async () => {
    const first = await groups.open({ group: 'proj' });
    const second = await groups.open({ group: 'proj', layout: 'window' });
    expect(second.windowId).not.toBe(first.windowId);
    expect(second.group).toBe('proj');
  });

  test('a group with panes in two windows adds to the tab with fewer of them', async () => {
    const first = await groups.open({ group: 'proj' });
    await groups.open({ group: 'proj' });
    const other = await groups.open({ group: 'proj', layout: 'window' });
    const third = await groups.open({ group: 'proj' });
    expect(third.windowId).toBe(other.windowId);
    expect(third.windowId).not.toBe(first.windowId);
  });

  test('without a group, a pane splits the anchor it is given', async () => {
    const orchestrator = iterm.addPane('7');
    const pane = await groups.open({ near: orchestrator.sessionId, layout: 'side' });
    expect(pane.windowId).toBe('7');
    expect(pane.group).toBeUndefined();
    expect(iterm.pane(pane.sessionId)?.group).toBeUndefined();
  });

  test('never uses the caller\'s own pane from the environment', async () => {
    process.env.ITERM_SESSION_ID = 'w0t0p0:P1';
    const mine = iterm.addPane('7');
    const pane = await groups.open({ group: 'proj' });
    expect(pane.windowId).not.toBe(mine.windowId);
    expect(iterm.scripts.some(s => s.includes('"P1"'))).toBe(false);
  });

  test('a bad group or anchor fails before iTerm is touched', async () => {
    await expect(groups.open({ group: 'a\tb' })).rejects.toThrow('group must be');
    await expect(groups.open({ near: 'a"b' })).rejects.toThrow('Invalid session id');
    expect(iterm.scripts).toEqual([]);
  });

  test('a pane that cannot be set up is closed again', async () => {
    const run = iterm.run;
    const manager = new SessionManager(async script => {
      if (script.includes('set variable named')) throw new Error('boom');
      return run(script);
    });
    await expect(new PaneGroups(manager).open({ group: 'proj' })).rejects.toThrow('boom');
    expect(iterm.panes).toEqual([]);
  });

  test('opens of one group at once end up in one window', async () => {
    const opened = await Promise.all([1, 2, 3].map(() => groups.open({ group: 'proj' })));
    expect(new Set(opened.map(p => p.windowId)).size).toBe(1);
    expect(iterm.inGroup('proj')).toHaveLength(3);
  });
});

describe('PaneGroups.list', () => {
  test('lists the panes of one group, or every pane with its group', async () => {
    const a = await groups.open({ group: 'a' });
    await groups.open({ group: 'b' });
    iterm.addPane('7');
    expect((await groups.list('a')).map(p => p.sessionId)).toEqual([a.sessionId]);
    expect(await groups.list('nobody')).toEqual([]);
    const all = await groups.list();
    expect(all).toHaveLength(3);
    expect(all.filter(p => p.group).map(p => p.group).sort()).toEqual(['a', 'b']);
  });
});

describe('PaneGroups.focusPane', () => {
  test('focuses the pane it is given and no other', async () => {
    const a = await groups.open({ group: 'proj' });
    await groups.open({ group: 'proj' });
    expect(await groups.focusPane(a.sessionId)).toEqual({ sessionId: a.sessionId });
    expect(iterm.focused).toEqual([a.sessionId]);
  });

  test('a pane that is not open is an error, unlike close: there is nothing to focus', async () => {
    await expect(groups.focusPane('GONE-1')).rejects.toThrow('iTerm session not found: GONE-1');
    expect(iterm.focused).toEqual([]);
  });
});

describe('PaneGroups.closePane', () => {
  test('closes a pane and leaves the others', async () => {
    const a = await groups.open({ group: 'proj' });
    const b = await groups.open({ group: 'proj' });
    expect(await groups.closePane(a.sessionId)).toEqual({ sessionId: a.sessionId, alreadyClosed: false });
    expect(iterm.panes.map(p => p.sessionId)).toEqual([b.sessionId]);
  });

  test('a pane that is already gone is not an error', async () => {
    expect(await groups.closePane('GONE-1')).toEqual({ sessionId: 'GONE-1', alreadyClosed: true });
  });

  /** A manager whose close script fails with `error` for the first `times` calls (the pane closes anyway when `closes`). */
  const failingClose = (times: number, error: string, closes: boolean) => {
    let left = times;
    const manager = new SessionManager(async script => {
      if (script.includes('close targetSession') && left-- > 0) {
        if (closes) await iterm.run(script);
        throw new Error(error);
      }
      return iterm.run(script);
    });
    manager.closeCheckMs = 0;
    return new PaneGroups(manager);
  };

  test('an error from iTerm as the pane closes is not a failure when the pane is gone', async () => {
    const pane = await groups.open({ group: 'proj' });
    const flaky = failingClose(1, 'osascript: Connection is invalid. (-609)', true);
    expect(await flaky.closePane(pane.sessionId)).toEqual({ sessionId: pane.sessionId, alreadyClosed: false });
    expect(iterm.panes).toEqual([]);
  });

  test('a close that failed without closing the pane is tried again', async () => {
    const pane = await groups.open({ group: 'proj' });
    const flaky = failingClose(1, 'osascript: Connection is invalid. (-609)', false);
    expect(await flaky.closePane(pane.sessionId)).toEqual({ sessionId: pane.sessionId, alreadyClosed: false });
    expect(iterm.panes).toEqual([]);
  });

  test('a pane that stays listed after the close is closed again', async () => {
    const pane = await groups.open({ group: 'proj' });
    let ignored = false;
    const manager = new SessionManager(async script => {
      if (script.includes('close targetSession') && !ignored) {
        ignored = true;
        return '';
      }
      return iterm.run(script);
    });
    manager.closeCheckMs = 0;
    expect(await new PaneGroups(manager).closePane(pane.sessionId)).toEqual({ sessionId: pane.sessionId, alreadyClosed: false });
    expect(iterm.panes).toEqual([]);
  });

  test('a close that keeps failing is reported with iTerm\'s error', async () => {
    const pane = await groups.open({ group: 'proj' });
    const broken = failingClose(10, 'iTerm is not responding', false);
    await expect(broken.closePane(pane.sessionId)).rejects.toThrow('iTerm is not responding');
    expect(iterm.panes).toHaveLength(1);
  });
});

describe('PaneGroups.closeGroup', () => {
  test('closes the window when only the group\'s panes are in it', async () => {
    const mine = iterm.addPane('7');
    await groups.open({ group: 'proj' });
    await groups.open({ group: 'proj' });
    const closed = await groups.closeGroup('proj');
    expect(closed.sessions).toHaveLength(2);
    expect(closed.windows).toHaveLength(1);
    expect(closed.sharedWindows).toEqual([]);
    expect(iterm.panes.map(p => p.sessionId)).toEqual([mine.sessionId]);
  });

  test('in a window that holds other panes, closes only the group\'s', async () => {
    const orchestrator = iterm.addPane('7');
    const worker = await groups.open({ group: 'proj', near: orchestrator.sessionId, layout: 'side' });
    expect(worker.windowId).toBe('7');
    const closed = await groups.closeGroup('proj');
    expect(closed).toEqual({ group: 'proj', sessions: [worker.sessionId], windows: [], sharedWindows: ['7'] });
    expect(iterm.panes.map(p => p.sessionId)).toEqual([orchestrator.sessionId]);
  });

  test('closes the group across windows and leaves other groups alone', async () => {
    await groups.open({ group: 'proj' });
    await groups.open({ group: 'proj', layout: 'window' });
    const other = await groups.open({ group: 'other' });
    const closed = await groups.closeGroup('proj');
    expect(closed.windows).toHaveLength(2);
    expect(iterm.panes.map(p => p.sessionId)).toEqual([other.sessionId]);
  });

  test('a group with no panes closes nothing', async () => {
    iterm.addPane('7');
    expect(await groups.closeGroup('nobody')).toEqual({ group: 'nobody', sessions: [], windows: [], sharedWindows: [] });
    expect(iterm.panes).toHaveLength(1);
  });

  test('checks by panes, not by the window list: a window that stays listed with its panes is a failure', async () => {
    await groups.open({ group: 'proj' });
    iterm.stuck = true;
    await expect(groups.closeGroup('proj')).rejects.toThrow('did not close');
  });
});

describe('PaneGroups.closeWindow', () => {
  test('closes a window by id and reports its panes', async () => {
    const pane = await groups.open({ group: 'proj' });
    expect(await groups.closeWindow(pane.windowId)).toEqual({ windows: [pane.windowId], sessions: [pane.sessionId] });
    expect(iterm.panes).toEqual([]);
  });

  test('a window with no panes counts as closed, and a bad id is refused', async () => {
    expect(await groups.closeWindow('999')).toEqual({ windows: ['999'], sessions: [] });
    await expect(groups.closeWindow('1; do shell script "x"')).rejects.toThrow('Invalid window id');
  });
});
