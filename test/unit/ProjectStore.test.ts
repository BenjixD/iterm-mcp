// @ts-nocheck
import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore, { slugify } from '../../src/ProjectStore.js';
import AgentLauncher, { shellQuote, renderBrief } from '../../src/AgentLauncher.js';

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

    expect(result.briefPath).toBe(join(home, 'projects', 'big-thing', 'briefs', 'api-auth--abc-1.md'));
    expect(readFileSync(result.briefPath, 'utf8')).toBe(prompt + '\n');
    expect(result.commandLine).toBe(
      `cd '${home}' && claude --name 'Big Thing · API Auth' --permission-mode plan "$(cat '${result.briefPath}')"`
    );

    const script = runner.mock.calls[0][0];
    expect(script).toContain('if (id of session si of tab ti of w) is "ABC-1" then');
    expect(script).toContain('set name to "Big Thing · API Auth"');
    expect(script).toContain('write text (ASCII character 13) newline NO');
    // The command's double quotes are escaped for AppleScript.
    expect(script).toContain('\\"$(cat');

    expect(store.get(project.id).sessions[0]).toMatchObject({
      sessionId: 'ABC-1', label: 'API Auth', kind: 'agent', workingDirectory: home, briefPath: result.briefPath,
    });
  });

  test('gives each pane its own brief file, even with the same default label', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner);
    const a = await launcher.launch({ sessionId: 'AAAA-1', workingDirectory: home, prompt: 'brief A' });
    const b = await launcher.launch({ sessionId: 'BBBB-2', workingDirectory: home, prompt: 'brief B' });
    expect(a.label).toBe(b.label);
    expect(a.briefPath).not.toBe(b.briefPath);
    expect(readFileSync(a.briefPath, 'utf8')).toBe('brief A\n');
    expect(readFileSync(b.briefPath, 'utf8')).toBe('brief B\n');
  });

  test('uses an existing promptFile as the brief', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const shared = join(home, 'rules.md');
    writeFileSync(shared, 'shared rules\n');
    const launcher = new AgentLauncher(store, runner);
    const result = await launcher.launch({ sessionId: 'A', workingDirectory: home, promptFile: shared });
    expect(result.briefPath).toBe(shared);
    expect(result.commandLine).toContain(`"$(cat '${shared}')"`);
    await expect(launcher.launch({ sessionId: 'B', workingDirectory: home, promptFile: join(home, 'nope.md') }))
      .rejects.toThrow('promptFile does not exist');
    await expect(launcher.launch({ sessionId: 'B', workingDirectory: home, promptFile: shared, prompt: 'x' }))
      .rejects.toThrow('not both');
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

describe('AgentLauncher.launchMany', () => {
  test('launches agents concurrently and registers each', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const runner = jest.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 30));
      inFlight--;
      return '';
    });
    const project = store.create({ name: 'P' });
    const results = await new AgentLauncher(store, runner).launchMany([
      { sessionId: 'A', workingDirectory: home, label: 'api', prompt: 'brief A', projectId: project.id },
      { sessionId: 'B', workingDirectory: home, label: 'web', prompt: 'brief B', projectId: project.id },
      { sessionId: 'C', workingDirectory: home, label: 'db', prompt: 'brief C', projectId: project.id },
    ]);
    expect(maxInFlight).toBe(3);
    expect(results.every(r => r.ok)).toBe(true);
    expect(store.get(project.id).sessions.map(s => s.label).sort()).toEqual(['api', 'db', 'web']);
    expect(readFileSync(results[1].result.briefPath, 'utf8')).toBe('brief B\n');
  });

  test('rejects duplicate sessions and labels in a batch, launching the rest', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const project = store.create({ name: 'P' });
    const results = await new AgentLauncher(store, runner).launchMany([
      { sessionId: 'A', workingDirectory: home, label: 'api', projectId: project.id },
      { sessionId: 'B', workingDirectory: home, label: 'API', projectId: project.id },
      { sessionId: 'C', workingDirectory: home, label: 'x' },
      { sessionId: 'C', workingDirectory: home, label: 'y' },
      { sessionId: 'D', workingDirectory: home, label: 'ok' },
      { sessionId: 'E', workingDirectory: join(home, 'missing'), label: 'bad' },
    ]);
    expect(results.map(r => r.ok)).toEqual([false, false, false, false, true, false]);
    expect(results[0].error).toContain('label "api" appears more than once');
    expect(results[2].error).toContain('same sessionId appears more than once');
    expect(results[5].error).toContain('does not exist');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  test('rejects a label already used by another session in the project', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const project = store.create({ name: 'P' });
    store.addSession(project.id, { sessionId: 'OLD', label: 'api' });
    await expect(new AgentLauncher(store, runner).launch({ sessionId: 'NEW', workingDirectory: home, label: 'api', projectId: project.id }))
      .rejects.toThrow('already used');
    // Relaunching in the same session with its own label is fine.
    await new AgentLauncher(store, runner).launch({ sessionId: 'OLD', workingDirectory: home, label: 'api', projectId: project.id });
  });
});

describe('brief placeholders', () => {
  const values = { label: 'p2', sessionId: 'S-2', projectId: 'guess-game', projectName: 'Guess Game', workingDirectory: '/w' };

  test('renderBrief fills known placeholders and ignores briefs without any', () => {
    expect(renderBrief('You are {{label}} in {{ projectName }} ({{projectId}}) at {{workingDirectory}}, pane {{sessionId}}.', values))
      .toBe('You are p2 in Guess Game (guess-game) at /w, pane S-2.');
    expect(renderBrief('no placeholders here', values)).toBeNull();
  });

  test('renderBrief rejects unknown placeholders', () => {
    expect(() => renderBrief('Hi {{lable}} and {{name}}', values)).toThrow('Unknown placeholder(s) in brief: {{lable}}, {{name}}');
  });

  test('a shared promptFile with {{label}} gives each agent its own filled-in brief', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const project = store.create({ name: 'Guess Game' });
    const shared = join(home, 'rules.md');
    writeFileSync(shared, 'You are player {{label}}. Write your number to secret-{{label}}.txt\n');
    const results = await new AgentLauncher(store, runner).launchMany(['p1', 'p2', 'p3'].map((label, i) => ({
      sessionId: `S-${i + 1}`, workingDirectory: home, label, projectId: project.id, promptFile: shared,
    })));
    expect(results.every(r => r.ok)).toBe(true);
    const briefs = results.map(r => readFileSync(r.result.briefPath, 'utf8'));
    expect(briefs).toEqual([
      'You are player p1. Write your number to secret-p1.txt\n',
      'You are player p2. Write your number to secret-p2.txt\n',
      'You are player p3. Write your number to secret-p3.txt\n',
    ]);
    expect(results.every(r => r.result.templated && r.result.briefPath !== shared)).toBe(true);
    // The shared file itself is untouched.
    expect(readFileSync(shared, 'utf8')).toContain('{{label}}');
  });

  test('a shared promptFile without placeholders is still used as is', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const shared = join(home, 'plain.md');
    writeFileSync(shared, 'same for everyone\n');
    const result = await new AgentLauncher(store, runner).launch({ sessionId: 'A', workingDirectory: home, promptFile: shared });
    expect(result.briefPath).toBe(shared);
    expect(result.templated).toBeUndefined();
  });
});
