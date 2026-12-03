// @ts-nocheck
import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore, { slugify } from '../../src/ProjectStore.js';
import AgentLauncher, { shellQuote } from '../../src/AgentLauncher.js';

let home;
let store;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-test-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('ProjectStore', () => {
  test('creates projects with unique slug ids and persists them', () => {
    const a = store.create({ name: 'Payments Revamp', description: 'x' });
    const b = store.create({ name: 'Payments Revamp' });
    expect(a.id).toBe('payments-revamp');
    expect(b.id).toBe('payments-revamp-2');
    expect(new ProjectStore(home).list().map(p => p.id)).toEqual(['payments-revamp', 'payments-revamp-2']);
  });

  test('rejects empty names and unknown projects', () => {
    expect(() => store.create({ name: '  ' })).toThrow('Project name is required');
    expect(() => store.requireProject('nope')).toThrow('Unknown project: nope');
  });

  test('adds, updates and removes sessions', () => {
    const p = store.create({ name: 'P' });
    store.addSession(p.id, { sessionId: 'S1', label: 'api', kind: 'agent', workingDirectory: '/r/api' });
    const updated = store.addSession(p.id, { sessionId: 'S1', label: 'api-v2', notes: 'owns auth' });
    expect(updated).toMatchObject({ sessionId: 'S1', label: 'api-v2', kind: 'agent', workingDirectory: '/r/api', notes: 'owns auth' });
    expect(store.get(p.id).sessions).toHaveLength(1);

    expect(store.removeSession(p.id, 'S1')).toBe(true);
    expect(store.removeSession(p.id, 'S1')).toBe(false);
  });

  test('a session moves when added to a different project', () => {
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    store.addSession(a.id, { sessionId: 'S1', label: 'x' });
    store.addSession(b.id, { sessionId: 'S1', label: 'x' });
    expect(store.get(a.id).sessions).toHaveLength(0);
    expect(store.get(b.id).sessions).toHaveLength(1);
  });

  test('deletes projects', () => {
    const p = store.create({ name: 'P' });
    store.delete(p.id);
    expect(store.list()).toEqual([]);
  });

  test('slugify', () => {
    expect(slugify('Café API / Auth!')).toBe('cafe-api-auth');
    expect(slugify('!!!')).toBe('item');
  });
});

describe('AgentLauncher', () => {
  test('shellQuote escapes single quotes', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  test('writes the brief, types the command, names the pane and registers the session', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const project = store.create({ name: 'Big Thing' });
    const launcher = new AgentLauncher(store, runner);

    const prompt = 'Line one with "quotes" and $HOME and `ticks`\nLine two with it\'s';
    const result = await launcher.launch({
      sessionId: 'ABC-1',
      workingDirectory: home,
      prompt,
      label: 'API Auth',
      projectId: project.id,
      extraArgs: '--permission-mode plan',
    });

    expect(result.briefPath).toBe(join(home, 'projects', 'big-thing', 'briefs', 'api-auth.md'));
    expect(readFileSync(result.briefPath, 'utf8')).toBe(prompt + '\n');
    expect(result.commandLine).toBe(
      `cd '${home}' && claude --name 'Big Thing · API Auth' --permission-mode plan "$(cat '${result.briefPath}')"`
    );

    const script = runner.mock.calls[0][0];
    expect(script).toContain('if (id of s) is "ABC-1" then');
    expect(script).toContain('set name to "Big Thing · API Auth"');
    // The command's double quotes are escaped for AppleScript.
    expect(script).toContain('\\"$(cat');

    expect(store.get(project.id).sessions[0]).toMatchObject({
      sessionId: 'ABC-1', label: 'API Auth', kind: 'agent', workingDirectory: home, briefPath: result.briefPath,
    });
  });

  test('starts without a brief or project and with a custom command', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const result = await new AgentLauncher(store, runner).launch({
      sessionId: 'ABC-2', workingDirectory: home, command: 'my-agent',
    });
    expect(result.briefPath).toBeUndefined();
    expect(result.commandLine).toBe(`cd '${home}' && my-agent`);
    expect(existsSync(join(home, 'briefs'))).toBe(false);
  });

  test('refuses to launch into its own session', async () => {
    process.env.ITERM_SESSION_ID = 'w0t0p0:OWN-1';
    const runner = jest.fn();
    try {
      await expect(new AgentLauncher(store, runner).launch({ sessionId: 'OWN-1', workingDirectory: home }))
        .rejects.toThrow('Refusing to launch');
      expect(runner).not.toHaveBeenCalled();
    } finally {
      delete process.env.ITERM_SESSION_ID;
    }
  });

  test('rejects missing directories and unknown projects before touching iTerm', async () => {
    const runner = jest.fn();
    const launcher = new AgentLauncher(store, runner);
    await expect(launcher.launch({ sessionId: 'A', workingDirectory: join(home, 'missing') }))
      .rejects.toThrow('does not exist');
    await expect(launcher.launch({ sessionId: 'A', workingDirectory: home, projectId: 'nope' }))
      .rejects.toThrow('Unknown project');
    expect(runner).not.toHaveBeenCalled();
  });
});
