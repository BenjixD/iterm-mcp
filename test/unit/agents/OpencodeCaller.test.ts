import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import { ownSessionId, withCaller } from '../../../src/terminal/ItermScript.js';
import { senderMarkFor } from '../../../src/tasks/sender.js';
import {
  CallerDeps, PaneInfo, checkClaimedPane, clearCallerCache, newOpencodeSessionId, opencodeExecutable, opencodeSessionIdOf, paneRunsAgent, resolveOpencodeCaller, titleFromPaneName,
} from '../../../src/agents/OpencodeCaller.js';

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-caller-'));
  store = new ProjectStore(home);
  clearCallerCache();
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

const pane = (sessionId: string, name: string, isCurrent = false): PaneInfo => ({ sessionId, name, tty: `/dev/tty-${sessionId}`, isCurrent });

function deps(panes: PaneInfo[], titles: Record<string, string>, opencodeTtys: string[]): CallerDeps {
  return {
    store,
    listPanes: async () => panes,
    sessionTitle: async id => titles[id],
    runsOpencode: async tty => opencodeTtys.includes(tty),
  };
}

describe('opencode session ids', () => {
  test('read from _meta', () => {
    expect(opencodeSessionIdOf({ 'ai.opencode/sessionID': 'ses_abc' })).toBe('ses_abc');
    expect(opencodeSessionIdOf({ 'ai.opencode/sessionID': 'nope' })).toBeUndefined();
    expect(opencodeSessionIdOf(undefined)).toBeUndefined();
  });
  test('new ids look like opencode ids and differ', () => {
    const a = newOpencodeSessionId();
    expect(a).toMatch(/^ses_[0-9A-Za-z]{26}$/);
    expect(newOpencodeSessionId()).not.toBe(a);
  });
  test('titleFromPaneName', () => {
    expect(titleFromPaneName('OC | Opencode support as default (opencode)')).toBe('Opencode support as default');
    expect(titleFromPaneName('OC | Fix (the) login')).toBe('Fix (the) login');
    expect(titleFromPaneName('~ (-zsh)')).toBeUndefined();
  });
});

describe('resolveOpencodeCaller', () => {
  test('a launched worker is found in the registry', async () => {
    store.create({ name: 'p' });
    store.addSession('p', { sessionId: 'PANE-W', label: 'w', kind: 'agent', agentSessionId: 'ses_worker' });
    const r = await resolveOpencodeCaller('ses_worker', deps([], {}, []));
    expect(r).toEqual({ pane: 'PANE-W', source: 'registry' });
  });

  test('the orchestrator is found by its pane title, even when another pane is focused', async () => {
    const panes = [pane('A', 'OC | Plan the release (opencode)'), pane('B', 'OC | Something else (opencode)', true), pane('C', '~ (-zsh)')];
    const r = await resolveOpencodeCaller('ses_orch', deps(panes, { ses_orch: 'Plan the release' }, ['/dev/tty-A', '/dev/tty-B']));
    expect(r).toEqual({ pane: 'A', source: 'title' });
  });

  test('a title shared by two panes falls back to the focused opencode pane', async () => {
    const panes = [pane('A', 'OC | Same (opencode)'), pane('B', 'OC | Same (opencode)', true)];
    const r = await resolveOpencodeCaller('ses_x', deps(panes, { ses_x: 'Same' }, ['/dev/tty-A', '/dev/tty-B']));
    expect(r).toEqual({ pane: 'B', source: 'focus' });
  });

  test('panes of known workers are not mistaken for the caller', async () => {
    store.create({ name: 'p' });
    store.addSession('p', { sessionId: 'W', label: 'w', kind: 'agent', agentSessionId: 'ses_worker' });
    const panes = [pane('W', 'OC | Same (opencode)', true), pane('O', 'OC | Same (opencode)')];
    const r = await resolveOpencodeCaller('ses_orch', deps(panes, { ses_orch: 'Same' }, ['/dev/tty-W', '/dev/tty-O']));
    expect(r).toEqual({ pane: 'O', source: 'title' });
  });

  test('no match and a focused shell pane: unknown', async () => {
    const r = await resolveOpencodeCaller('ses_y', deps([pane('S', '~ (-zsh)', true)], {}, []));
    expect(r).toEqual({ pane: undefined, source: 'none' });
  });

  test('the orchestrator recorded on a project is found from the registry', async () => {
    store.create({ name: 'p', orchestratorSessionId: 'ORCH', orchestratorAgentSessionId: 'ses_o' });
    const r = await resolveOpencodeCaller('ses_o', deps([], {}, []));
    expect(r).toEqual({ pane: 'ORCH', source: 'registry' });
  });
});

describe('agents outside a project', () => {
  test('a launched agent with no project is found in the registry', async () => {
    store.recordAgent({ agentSessionId: 'ses_solo', sessionId: 'SOLO', label: 'helper' });
    expect(await resolveOpencodeCaller('ses_solo', deps([], {}, []))).toEqual({ pane: 'SOLO', source: 'registry' });
  });

  test('closed panes are forgotten', () => {
    store.recordAgent({ agentSessionId: 'ses_1', sessionId: 'P1' });
    store.recordAgent({ agentSessionId: 'ses_2', sessionId: 'P2' });
    store.forgetAgentPanes(['P1', 'NOPE']);
    expect(store.agents().map(a => a.sessionId)).toEqual(['P2']);
  });

  test('relaunching in a pane replaces its old record', () => {
    store.recordAgent({ agentSessionId: 'ses_1', sessionId: 'P' });
    store.recordAgent({ agentSessionId: 'ses_2', sessionId: 'P' });
    expect(store.findAgent('ses_1')).toBeUndefined();
    expect(store.findAgent('ses_2')?.sessionId).toBe('P');
  });

  test('the focused pane of a launched agent is never guessed as someone else', async () => {
    store.recordAgent({ agentSessionId: 'ses_solo', sessionId: 'SOLO' });
    const r = await resolveOpencodeCaller('ses_orch', deps([pane('SOLO', 'OC | x (opencode)', true)], {}, ['/dev/tty-SOLO']));
    expect(r).toEqual({ pane: undefined, source: 'none' });
  });

  test('a registry entry made after a guess wins straight away', async () => {
    const panes = [pane('F', 'OC | a (opencode)', true), pane('O', 'OC | b (opencode)')];
    const d = deps(panes, {}, ['/dev/tty-F', '/dev/tty-O']);
    expect((await resolveOpencodeCaller('ses_o', d)).source).toBe('focus');
    store.create({ name: 'p', orchestratorSessionId: 'O', orchestratorAgentSessionId: 'ses_o' });
    expect(await resolveOpencodeCaller('ses_o', d)).toEqual({ pane: 'O', source: 'registry' });
  });
});

describe('checkClaimedPane', () => {
  const panes = [pane('MINE', 'OC | me (opencode)'), pane('SHELL', '~ (-zsh)'), pane('W', 'OC | w (opencode)')];
  const d = () => deps(panes, {}, ['/dev/tty-MINE', '/dev/tty-W']);

  test('accepts an existing pane running opencode', async () => {
    expect(await checkClaimedPane('ses_o', 'MINE', d())).toBeUndefined();
  });
  test('rejects missing panes and panes not running opencode', async () => {
    expect(await checkClaimedPane('ses_o', 'NOPE', d())).toMatch(/no pane/);
    expect(await checkClaimedPane('ses_o', 'SHELL', d())).toMatch(/not running opencode/);
  });
  test('a worker cannot claim another pane, and no one can claim a worker\'s pane', async () => {
    store.recordAgent({ agentSessionId: 'ses_w', sessionId: 'W', label: 'alpha' });
    expect(await checkClaimedPane('ses_w', 'MINE', d())).toMatch(/registered in pane W/);
    expect(await checkClaimedPane('ses_o', 'W', d())).toMatch(/belongs to agent "alpha"/);
    expect(await checkClaimedPane('ses_w', 'W', d())).toBeUndefined();
  });
});

describe('withCaller', () => {
  test('ownSessionId follows the caller, ignoring the environment', () => {
    expect(withCaller({ pane: 'P1' }, () => ownSessionId({ ITERM_SESSION_ID: 'w0t0p0:ENV' }))).toBe('P1');
    expect(withCaller({ pane: undefined }, () => ownSessionId({ ITERM_SESSION_ID: 'w0t0p0:ENV' }))).toBeUndefined();
    expect(ownSessionId({ ITERM_SESSION_ID: 'w0t0p0:ENV' })).toBe('ENV');
  });

  test('sender markers use the caller pane', () => {
    store.create({ name: 'p', orchestratorSessionId: 'ORCH' });
    store.addSession('p', { sessionId: 'A', label: 'alpha', kind: 'agent' });
    store.addSession('p', { sessionId: 'B', label: 'beta', kind: 'agent' });
    expect(withCaller({ pane: 'ORCH' }, () => senderMarkFor('A', store))?.sender).toBe('orchestrator');
    expect(withCaller({ pane: 'A' }, () => senderMarkFor('B', store))?.sender).toBe('alpha');
  });
});

import { checkOpencodeTab } from '../../../src/agents/OpencodeCaller.js';

describe('checkOpencodeTab', () => {
  const deps = (title: string | undefined, active: string[] = []) => ({ sessionTitle: async () => title, active: async () => new Set(active) });
  test('a pane showing its own session is fine', async () => {
    expect(await checkOpencodeTab('OC | Sandbox proxy JWT plan (opencode)', 'ses_1', deps('Sandbox proxy JWT plan'))).toBeUndefined();
  });
  test('a pane showing a stale tab is flagged, with whether the real session is working', async () => {
    expect(await checkOpencodeTab('OC | New session (opencode)', 'ses_1', deps('Sandbox proxy JWT plan', ['ses_1'])))
      .toEqual({ showing: 'New session', launched: 'Sandbox proxy JWT plan', running: true });
  });
  test('cannot tell: not an opencode pane name, or no title', async () => {
    expect(await checkOpencodeTab('Chat (-zsh)', 'ses_1', deps('x'))).toBeUndefined();
    expect(await checkOpencodeTab('OC | New session (opencode)', 'ses_1', deps(undefined))).toBeUndefined();
  });
});

describe('opencodeExecutable', () => {
  test('looks at the process tree once and remembers the answer', () => {
    const ancestors = jest.fn(() => [
      { pid: 20, ppid: 10, comm: '/usr/bin/node', args: 'node server.js' },
      { pid: 10, ppid: 1, comm: '/opt/bin/opencode', args: 'opencode' },
    ]);
    expect(opencodeExecutable(ancestors)).toBe('/opt/bin/opencode');
    expect(opencodeExecutable(ancestors)).toBe('/opt/bin/opencode');
    expect(opencodeExecutable(() => { throw new Error('ps failed'); })).toBe('/opt/bin/opencode');
    expect(ancestors).toHaveBeenCalledTimes(1);
  });
});

describe('paneRunsAgent', () => {
  test('reads the one pane\'s tty, not the whole pane list', async () => {
    const run = jest.fn(async (_script: string) => '\n');
    expect(await paneRunsAgent('PANE-1', run)).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    const script = run.mock.calls[0][0];
    expect(script).toContain('return tty');
    expect(script).toContain('is "PANE-1" then');
    expect(script).not.toContain('"ROW"');
  });

  test('a pane that is gone is "can\'t tell", other failures are raised', async () => {
    const gone = jest.fn(async () => { throw new Error('execution error: iTerm session not found: PANE-1 (-2700)'); });
    expect(await paneRunsAgent('PANE-1', gone)).toBeUndefined();
    expect(gone).toHaveBeenCalledTimes(1);
    await expect(paneRunsAgent('PANE-1', async () => { throw new Error('iTerm is not running'); })).rejects.toThrow('not running');
  });
});

import { clearTitleCache, opencodeSessionTitle } from '../../../src/agents/OpencodeCaller.js';

describe('opencodeSessionTitle', () => {
  beforeEach(() => clearTitleCache());

  test('a title is looked up once a minute, per session', async () => {
    const fetch = jest.fn(async (id) => `title of ${id}`);
    let t = 1_000;
    const now = () => t;
    expect(await opencodeSessionTitle('ses_1', fetch, now)).toBe('title of ses_1');
    expect(await opencodeSessionTitle('ses_1', fetch, now)).toBe('title of ses_1');
    expect(fetch).toHaveBeenCalledTimes(1);
    await opencodeSessionTitle('ses_2', fetch, now);
    expect(fetch).toHaveBeenCalledTimes(2);
    t += 61_000;
    await opencodeSessionTitle('ses_1', fetch, now);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test('a failed lookup is not kept', async () => {
    const fetch = jest.fn<(id: string) => Promise<string | undefined>>().mockRejectedValueOnce(new Error('cli failed')).mockResolvedValue('t');
    await expect(opencodeSessionTitle('ses_1', fetch)).rejects.toThrow('cli failed');
    expect(await opencodeSessionTitle('ses_1', fetch)).toBe('t');
  });
});
