import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../../../src/cli/index.js';
import PaneGroups from '../../../src/terminal/PaneGroups.js';
import SessionManager from '../../../src/terminal/SessionManager.js';
import { FakeIterm } from '../../helpers/fakeIterm.js';

let iterm: FakeIterm;
let groups: PaneGroups;
let home: string;
const savedHome = process.env.ITERM_MCP_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-cli-'));
  process.env.ITERM_MCP_HOME = home;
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

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const status = await runCli(argv, { out: line => out.push(line), err: line => err.push(line) }, groups);
  return { status, out, err };
}

describe('runCli', () => {
  test('pane open prints the new pane\'s sessionId and nothing else', async () => {
    const { status, out, err } = await cli('pane', 'open', '--title', 't', '--group', 'proj', '--', 'sleep', '300');
    expect(status).toBe(0);
    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    expect(iterm.pane(out[0])).toMatchObject({ group: 'proj' });
    expect(iterm.pane(out[0])!.typed[0]).toContain('sleep 300');
  });

  test('pane open refuses a pane titled orchestrator unless --spawn, and opens nothing', async () => {
    const refused = await cli('pane', 'open', '--title', 'orchestrator', '--group', 'proj', '--', 'opencode', '--session', 'ses_1');
    expect(refused.status).toBe(1);
    expect(refused.out).toEqual([]);
    expect(refused.err.join('\n')).toContain('never opened for the orchestrator');
    expect(iterm.windowIds()).toEqual([]);
    const spawned = await cli('pane', 'open', '--title', 'orchestrator', '--group', 'proj', '--spawn', '--', 'opencode', '--session', 'ses_1');
    expect(spawned.status).toBe(0);
    expect(iterm.pane(spawned.out[0])).toMatchObject({ group: 'proj' });
  });

  test('pane open --json prints one JSON object', async () => {
    const { out } = await cli('pane', 'open', '--group', 'proj', '--json');
    const pane = JSON.parse(out[0]);
    expect(out).toHaveLength(1);
    expect(pane).toMatchObject({ layout: 'window', group: 'proj' });
    expect(iterm.pane(pane.sessionId)).toBeDefined();
  });

  test('pane list --json gives the group\'s panes', async () => {
    const a = (await cli('pane', 'open', '--group', 'proj')).out[0];
    const b = (await cli('pane', 'open', '--group', 'proj')).out[0];
    await cli('pane', 'open', '--group', 'other');
    const { status, out } = await cli('pane', 'list', '--group', 'proj', '--json');
    expect(status).toBe(0);
    const panes = JSON.parse(out[0]);
    expect(panes.map((p: { sessionId: string }) => p.sessionId).sort()).toEqual([a, b].sort());
    expect(panes[0]).toMatchObject({ group: 'proj' });
    expect(panes[0]).toHaveProperty('windowId');
  });

  test('pane list without --json prints one tab-separated line per pane', async () => {
    const id = (await cli('pane', 'open', '--group', 'proj', '--title', 'coder')).out[0];
    const { out } = await cli('pane', 'list', '--group', 'proj');
    expect(out).toEqual([[id, iterm.pane(id)!.windowId, '1', 'proj', 'coder'].join('\t')]);
  });

  test('pane close closes one pane quietly, and twice is fine', async () => {
    const a = (await cli('pane', 'open', '--group', 'proj')).out[0];
    const b = (await cli('pane', 'open', '--group', 'proj')).out[0];
    expect(await cli('pane', 'close', a)).toEqual({ status: 0, out: [], err: [] });
    expect(iterm.panes.map(p => p.sessionId)).toEqual([b]);
    expect((await cli('pane', 'close', a, '--json')).out).toEqual([JSON.stringify({ sessionId: a, alreadyClosed: true })]);
  });

  test('pane focus brings one pane forward, quietly or as json', async () => {
    const a = (await cli('pane', 'open', '--group', 'proj')).out[0];
    const b = (await cli('pane', 'open', '--group', 'proj')).out[0];
    expect(await cli('pane', 'focus', a)).toEqual({ status: 0, out: [], err: [] });
    expect((await cli('pane', 'focus', b, '--json')).out).toEqual([JSON.stringify({ sessionId: b })]);
    expect(iterm.focused).toEqual([a, b]);
  });

  test('pane focus on a pane that is not open fails with a message and status 1; no id is a usage error', async () => {
    const missing = await cli('pane', 'focus', 'GONE-1');
    expect(missing.status).toBe(1);
    expect(missing.out).toEqual([]);
    expect(missing.err).toEqual(['iterm-mcp: iTerm session not found: GONE-1']);
    expect((await cli('pane', 'focus')).status).toBe(2);
  });

  test('window close --group closes the group\'s window and nothing else', async () => {
    const mine = iterm.addPane('7');
    await cli('pane', 'open', '--group', 'proj');
    await cli('pane', 'open', '--group', 'proj');
    const { status, out } = await cli('window', 'close', '--group', 'proj');
    expect(status).toBe(0);
    expect(out).toEqual([]);
    expect(iterm.panes.map(p => p.sessionId)).toEqual([mine.sessionId]);
  });

  test('window close --window --json says what closed', async () => {
    const id = (await cli('pane', 'open', '--group', 'proj')).out[0];
    const windowId = iterm.pane(id)!.windowId;
    const { out } = await cli('window', 'close', '--window', windowId, '--json');
    expect(JSON.parse(out[0])).toEqual({ windows: [windowId], sessions: [id] });
  });

  test('a failure is a message on stderr, status 1 and nothing on stdout', async () => {
    iterm.stuck = true;
    await cli('pane', 'open', '--group', 'proj');
    const { status, out, err } = await cli('window', 'close', '--group', 'proj');
    expect(status).toBe(1);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^iterm-mcp: Window \d+ did not close/);
  });

  test('a bad group or session id fails with status 1 and a message', async () => {
    const group = await cli('pane', 'open', '--group', 'a\tb');
    expect(group.status).toBe(1);
    expect(group.err[0]).toContain('group must be');
    const id = await cli('pane', 'close', 'a"b');
    expect(id.status).toBe(1);
    expect(id.err[0]).toContain('Invalid session id');
  });

  test('wrong usage is status 2 with the usage text on stderr', async () => {
    const { status, out, err } = await cli('pane', 'open', '--layout', 'diagonal');
    expect(status).toBe(2);
    expect(out).toEqual([]);
    expect(err[0]).toContain('--layout must be side, bottom or window');
    expect(err[0]).toContain('Usage:');
    expect(iterm.scripts).toEqual([]);
  });

  test('help goes to stdout with status 0', async () => {
    const { status, out } = await cli('--help');
    expect(status).toBe(0);
    expect(out[0]).toContain('iterm-mcp pane open');
  });
});
