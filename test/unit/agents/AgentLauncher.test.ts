import { describe, expect, jest, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AgentLauncher, { resolveAgentCommand, shellQuote, renderBrief } from '../../../src/agents/AgentLauncher.js';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';

const build = (dir: string, cmd: string, extra?: string, brief?: string, name?: string, addDir?: string) =>
  new AgentLauncher(new ProjectStore('/nonexistent'), async () => '').buildCommandLine(dir, cmd, extra, brief, name, addDir, {});

describe('buildCommandLine brief placement', () => {
  test('addDir + brief: -- precedes the brief so --add-dir does not swallow it', () => {
    expect(build('/r', 'claude', undefined, '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && claude --name 'N' --add-dir '/p' -- "$(cat '/b.md')"`);
  });

  test('addDir + extraArgs + brief', () => {
    expect(build('/r', 'claude', '--permission-mode plan', '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && claude --name 'N' --add-dir '/p' --permission-mode plan -- "$(cat '/b.md')"`);
  });

  test('extraArgs already ending in -- does not get a second --', () => {
    expect(build('/r', 'claude', '--model x --', '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && claude --name 'N' --add-dir '/p' --model x -- "$(cat '/b.md')"`);
    expect(build('/r', 'claude', '--', '/b.md'))
      .toBe(`cd '/r' && claude -- "$(cat '/b.md')"`);
  });

  test('without addDir the brief still follows --', () => {
    expect(build('/r', 'claude', undefined, '/b.md'))
      .toBe(`cd '/r' && claude -- "$(cat '/b.md')"`);
  });

  test('no brief: no --', () => {
    expect(build('/r', 'claude', '--model x', undefined, 'N', '/p'))
      .toBe(`cd '/r' && claude --name 'N' --add-dir '/p' --model x`);
  });

  test('non-claude command is left alone', () => {
    expect(build('/r', 'bash', '-x', '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && bash -x "$(cat '/b.md')"`);
  });

  test('opencode gets the brief through --prompt and no claude-only flags', () => {
    expect(build('/r', 'opencode', undefined, '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && opencode --prompt "$(cat '/b.md')"`);
    expect(build('/r', '/usr/local/bin/opencode', '--auto', '/b.md'))
      .toBe(`cd '/r' && /usr/local/bin/opencode --auto --prompt "$(cat '/b.md')"`);
    expect(build('/r', 'opencode', undefined, undefined, 'N', '/p'))
      .toBe(`cd '/r' && opencode`);
  });

  test('opencode is started with the session id chosen for it', () => {
    expect(new AgentLauncher(new ProjectStore('/nonexistent'), async () => '')
      .buildCommandLine('/r', 'opencode', undefined, '/b.md', 'N', undefined, {}, 'ses_abc'))
      .toBe(`cd '/r' && opencode --session 'ses_abc' --prompt "$(cat '/b.md')"`);
    expect(new AgentLauncher(new ProjectStore('/nonexistent'), async () => '')
      .buildCommandLine('/r', 'claude', undefined, undefined, undefined, undefined, {}, 'ses_abc'))
      .toBe(`cd '/r' && claude`);
  });
});


describe('resolveAgentCommand', () => {
  test('explicit command wins', () => {
    expect(resolveAgentCommand('claude', { ITERM_MCP_AGENT_COMMAND: 'x' }, () => 'opencode')).toBe('claude');
  });
  test('env override beats detection', () => {
    expect(resolveAgentCommand(undefined, { ITERM_MCP_AGENT_COMMAND: 'x' }, () => 'opencode')).toBe('x');
  });
  test('follows the orchestrator', () => {
    expect(resolveAgentCommand(undefined, {}, () => 'opencode')).toBe('opencode');
    expect(resolveAgentCommand(undefined, {}, () => 'claude')).toBe('claude');
  });
  test('falls back to claude', () => {
    expect(resolveAgentCommand('  ', {}, () => undefined)).toBe('claude');
  });
});

describe('launchMany with opencode', () => {
  test('agents in the same directory share one `opencode models` run', async () => {
    const dirA = mkdtempSync(join(tmpdir(), 'iterm-mcp-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'iterm-mcp-b-'));
    const listModels = jest.fn(async (_dir: string) => ['anthropic/claude-sonnet-5-5']);
    const home = mkdtempSync(join(tmpdir(), 'iterm-mcp-home-'));
    try {
      const launcher = new AgentLauncher(new ProjectStore(home), async () => '', { timeoutMs: 20, pollMs: 5 }, { listModels, createSession: async () => {} });
      const results = await launcher.launchMany(
        [dirA, dirA, dirA, dirB].map((workingDirectory, i) => ({ sessionId: `S${i}`, workingDirectory, command: 'opencode', label: `w${i}`, model: 'anthropic/claude-sonnet-5-5' })),
      );
      expect(results.every(r => r.ok)).toBe(true);
      expect(listModels.mock.calls.map(c => c[0]).sort()).toEqual([dirA, dirB].sort());
    } finally {
      for (const d of [dirA, dirB, home]) rmSync(d, { recursive: true, force: true });
    }
  });
});

/** A launchMany outcome that must have succeeded, or must have failed. */
type Outcome = Awaited<ReturnType<AgentLauncher['launchMany']>>[number];
const okOf = (o: Outcome) => { if (!o.ok) throw new Error(`launch failed: ${o.error}`); return o.result; };
const errOf = (o: Outcome) => { if (o.ok) throw new Error('expected the launch to fail'); return o.error; };

const FAST = { timeoutMs: 30, pollMs: 5, stableMs: 0 };

// The AppleScript that reads a pane's contents (the launcher polls it after starting Claude).
const READ_SCRIPT = /return (my tailText\()?contents/;

// The launcher otherwise follows whichever agent is running the tests.
process.env.ITERM_MCP_AGENT_COMMAND = 'claude';

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-test-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('AgentLauncher', () => {
  test('shellQuote escapes single quotes', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  test('writes the brief, types the command, names the pane and registers the session', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const project = store.create({ name: 'Big Thing' });
    const launcher = new AgentLauncher(store, runner, FAST);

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
    expect(readFileSync(result.briefPath!, 'utf8')).toBe(prompt + '\n');
    expect(result.commandLine).toBe(
      `cd '${home}' && claude --model 'claude-sonnet-5-5' --name 'Big Thing · API Auth' --add-dir '${join(home, 'projects', 'big-thing')}' --permission-mode plan`
    );

    const script = runner.mock.calls[0][0];
    expect(script).toContain('if (item si of sessionIds) is "ABC-1" then');
    expect(script).toContain('set name to "Big Thing · API Auth"');
    expect(script).toContain('write text (ASCII character 13) newline NO');
    // The brief is not on the command line; it is typed once the agent is ready.
    expect(script).not.toContain('$(cat');

    expect(store.get(project.id)!.sessions[0]).toMatchObject({
      sessionId: 'ABC-1', label: 'API Auth', kind: 'agent', workingDirectory: home, briefPath: result.briefPath,
    });
  });

  test('gives each pane its own brief file, even with the same default label', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST);
    const a = await launcher.launch({ sessionId: 'AAAA-1', workingDirectory: home, prompt: 'brief A' });
    const b = await launcher.launch({ sessionId: 'BBBB-2', workingDirectory: home, prompt: 'brief B' });
    expect(a.label).toBe(b.label);
    expect(a.briefPath).not.toBe(b.briefPath);
    expect(readFileSync(a.briefPath!, 'utf8')).toBe('brief A\n');
    expect(readFileSync(b.briefPath!, 'utf8')).toBe('brief B\n');
  });

  test('uses an existing promptFile as the brief', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const shared = join(home, 'rules.md');
    writeFileSync(shared, 'shared rules\n');
    const launcher = new AgentLauncher(store, runner, FAST);
    const result = await launcher.launch({ sessionId: 'A', workingDirectory: home, promptFile: shared });
    expect(result.briefPath).toBe(shared);
    expect(result.briefDelivery).toBe('when-ready');
    expect(launcher.briefDelivery('A')).toBeInstanceOf(Promise);
    expect(launcher.briefDelivery('nobody')).toBeUndefined();
    expect(result.commandLine).not.toContain('$(cat');
    await expect(launcher.launch({ sessionId: 'B', workingDirectory: home, promptFile: join(home, 'nope.md') }))
      .rejects.toThrow('promptFile does not exist');
    await expect(launcher.launch({ sessionId: 'B', workingDirectory: home, promptFile: shared, prompt: 'x' }))
      .rejects.toThrow('not both');
  });

  test('records an opencode agent\'s session id, with or without a project', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async () => {}, listModels: async () => [] });
    const solo = await launcher.launch({ sessionId: 'SOLO', workingDirectory: home, prompt: 'hi', command: 'opencode' });
    expect(solo.agentSessionId).toMatch(/^ses_/);
    expect(solo.commandLine).toContain(`--session '${solo.agentSessionId}'`);
    expect(store.findAgent(solo.agentSessionId!)).toMatchObject({ sessionId: 'SOLO' });

    store.create({ name: 'Team' });
    const member = await launcher.launch({ sessionId: 'M', workingDirectory: home, prompt: 'hi', command: 'opencode', projectId: 'team', label: 'm' });
    expect(store.findAgent(member.agentSessionId!)).toMatchObject({ sessionId: 'M', projectId: 'team', label: 'm' });
    expect(store.get('team')!.sessions[0].agentSessionId).toBe(member.agentSessionId);

    const claude = await launcher.launch({ sessionId: 'C', workingDirectory: home, command: 'claude' });
    expect(claude.agentSessionId).toBeUndefined();
  });

  test('workers get Claude Sonnet 5.5 unless told otherwise', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const created: Array<[string, string, object]> = [];
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async (id, dir, model) => { created.push([id, dir, model]); }, listModels: async () => [] });

    const c = await launcher.launch({ sessionId: 'C1', workingDirectory: home, command: 'claude' });
    expect(c.model).toBe('claude-sonnet-5-5');
    expect(c.commandLine).toContain(`claude --model 'claude-sonnet-5-5'`);

    const o = await launcher.launch({ sessionId: 'O1', workingDirectory: home, command: 'opencode', prompt: 'hi' });
    expect(o.model).toBe('claude-sonnet-5-5');
    expect(created).toEqual([[o.agentSessionId, home, { providerID: 'anthropic', id: 'claude-sonnet-5-5' }]]);
    expect(o.commandLine).not.toContain('--model');

    const picked = await launcher.launch({ sessionId: 'C2', workingDirectory: home, command: 'claude', model: 'anthropic/claude-opus-5-5' });
    expect(picked.commandLine).toContain(`--model 'claude-opus-5-5'`);
    const own = await launcher.launch({ sessionId: 'C3', workingDirectory: home, command: 'claude', extraArgs: '--model haiku' });
    expect(own.commandLine).not.toContain('sonnet');
    expect(own.model).toBeUndefined();
    const cliDefault = await launcher.launch({ sessionId: 'C4', workingDirectory: home, command: 'claude', model: 'default' });
    expect(cliDefault.commandLine).not.toContain('--model');
    const shell = await launcher.launch({ sessionId: 'S1', workingDirectory: home, command: 'bash' });
    expect(shell.commandLine).not.toContain('--model');
  });

  test('an opencode worker still starts if its model cannot be set', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async () => { throw new Error('unknown model'); }, listModels: async () => [] });
    const o = await launcher.launch({ sessionId: 'O2', workingDirectory: home, command: 'opencode', model: 'nope/x' });
    expect(o.model).toBeUndefined();
    expect(o.warning).toMatch(/Could not set the model to nope\/x \(unknown model\)/);
    expect(runner).toHaveBeenCalled();
  });

  test('opencode: a model not allowed in the directory fails before anything is typed', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const models = async () => ['google/gemini-3.8-flash', 'openrouter/anthropic/claude-opus-5', 'openrouter/anthropic/claude-sonnet-5.5'];
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async () => {}, listModels: models });
    await expect(launcher.launch({ sessionId: 'O3', workingDirectory: home, command: 'opencode', model: 'claude-opus-4-8' }))
      .rejects.toThrow(/claude-opus-4-8 is not available to opencode in .*Pick one of: openrouter\/anthropic\/claude-opus-5$/);
    expect(runner).not.toHaveBeenCalled();
    // The same model through an allowed provider is used instead.
    const o = await launcher.launch({ sessionId: 'O4', workingDirectory: home, command: 'opencode', model: 'claude-sonnet-5-5' });
    expect(o.model).toBe('openrouter/anthropic/claude-sonnet-5.5');
    expect(o.warning).toMatch(/same model through another provider/);
  });

  test('opencode: a brief that never went in is a problem, not a success', async () => {
    const unavailable = readFileSync(new URL('../../fixtures/opencode-model-unavailable.txt', import.meta.url), 'utf8');
    const done = readFileSync(new URL('../../fixtures/opencode-done-narrow.txt', import.meta.url), 'utf8');
    const fast = { ...FAST, timeoutMs: 2_000, unsentMs: 20 };
    const typed = (screen: string) => jest.fn(async (script: string) => /return (my tailText\()?contents/.test(script) ? screen : '');
    const launcher = (screen: string) => new AgentLauncher(store, typed(screen), fast, { createSession: async () => {}, listModels: async () => [] });

    const bad = await launcher(unavailable).launchMany([{ sessionId: 'U1', workingDirectory: home, command: 'opencode', prompt: 'go', label: 'u1' }]);
    expect(bad[0]).toMatchObject({ ok: false, launched: true, state: 'model-unavailable', label: 'u1' });
    expect(errOf(bad[0])).toMatch(/unavailable/);

    const box = ['', '  ┃', '  ┃  go', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(60), '  …/r  ctrl+p commands'].join('\n');
    const unsent = await launcher(box).launch({ sessionId: 'U2', workingDirectory: home, command: 'opencode', prompt: 'go' });
    expect(unsent.problem).toMatchObject({ state: 'unsent' });
    expect(unsent.briefSubmitted).toBe(false);

    const good = await launcher(done).launch({ sessionId: 'U3', workingDirectory: home, command: 'opencode', prompt: 'go' });
    expect(good).toMatchObject({ briefSubmitted: true });
    expect(good.problem).toBeUndefined();
  });

  test('relaunch_agent: quits the old agent and restarts it with the same label, role and brief on a new model', async () => {
    const unavailable = readFileSync(new URL('../../fixtures/opencode-model-unavailable.txt', import.meta.url), 'utf8');
    const done = readFileSync(new URL('../../fixtures/opencode-done-narrow.txt', import.meta.url), 'utf8');
    store.create({ name: 'Team' });
    const fast = { ...FAST, timeoutMs: 2_000, unsentMs: 20, quitWaitMs: 20 };
    let screen = unavailable;
    const scripts = [];
    const runner = jest.fn(async (script: string) => { scripts.push(script); return /return (my tailText\()?contents/.test(script) ? screen : ''; });
    let running = true;
    const deleted: string[] = [];
    const deps = {
      createSession: async () => {}, listModels: async () => [],
      deleteSession: async (id: string) => { deleted.push(id); },
      agentRunning: async () => running,
    };
    const launcher = new AgentLauncher(store, runner, fast, deps);
    const first = await launcher.launch({ sessionId: 'R1', workingDirectory: home, command: 'opencode', prompt: 'You are {{label}}', label: 'proxy', role: 'Owns the proxy', projectId: 'team' });
    expect(first.problem!.state).toBe('model-unavailable');

    // The second Ctrl-C quits it; then the new agent comes up fine.
    let ctrlC = 0;
    runner.mockImplementation(async (script) => {
      scripts.push(script);
      if (script.includes('ASCII character 3)')) { if (++ctrlC === 2) { running = false; screen = '$ '; } return ''; }
      if (script.includes('opencode --session')) screen = done;
      return /return (my tailText\()?contents/.test(script) ? screen : '';
    });
    const again = await launcher.relaunch({ sessionId: 'R1', model: 'openrouter/anthropic/claude-opus-5.5', command: 'opencode' });
    expect(ctrlC).toBe(2);
    expect(again).toMatchObject({ label: 'proxy', quitPrevious: true, briefSubmitted: true, model: 'openrouter/anthropic/claude-opus-5.5', briefPath: first.briefPath, removedAgentSessionId: first.agentSessionId });
    expect(again.problem).toBeUndefined();
    expect(deleted).toEqual([first.agentSessionId]);
    expect(readFileSync(first.briefPath!, 'utf8')).toBe('You are proxy\n');
    const entry = store.get('team')!.sessions.find(s => s.sessionId === 'R1');
    expect(entry).toMatchObject({ label: 'proxy', role: 'Owns the proxy', agentSessionId: again.agentSessionId });
    expect(store.get('team')!.sessions).toHaveLength(1);
  });

  test('relaunch_agent needs a working directory for a pane outside any project', async () => {
    const launcher = new AgentLauncher(store, jest.fn<RunAppleScript>().mockResolvedValue(''), FAST, { agentRunning: async () => false });
    await expect(launcher.relaunch({ sessionId: 'LOOSE' })).rejects.toThrow(/pass workingDirectory/);
  });

  test('starts without a brief or project and with a custom command', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const result = await new AgentLauncher(store, runner, FAST).launch({
      sessionId: 'ABC-2', workingDirectory: home, command: 'my-agent',
    });
    expect(result.briefPath).toBeUndefined();
    expect(result.commandLine).toBe(`cd '${home}' && my-agent`);
    expect(existsSync(join(home, 'briefs'))).toBe(false);
  });

  test('refuses to launch into its own session', async () => {
    process.env.ITERM_SESSION_ID = 'w0t0p0:OWN-1';
    const runner = jest.fn<RunAppleScript>();
    try {
      await expect(new AgentLauncher(store, runner, FAST).launch({ sessionId: 'OWN-1', workingDirectory: home }))
        .rejects.toThrow('Refusing to launch');
      expect(runner).not.toHaveBeenCalled();
    } finally {
      delete process.env.ITERM_SESSION_ID;
    }
  });

  test('rejects missing directories and unknown projects before touching iTerm', async () => {
    const runner = jest.fn<RunAppleScript>();
    const launcher = new AgentLauncher(store, runner, FAST);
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
    const runner = jest.fn(async (script: string) => {
      if (READ_SCRIPT.test(script)) return '  ? for shortcuts'; // Claude's input box: the brief goes in
      if (!script.includes('set name to')) return ''; // only count the launches themselves
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 30));
      inFlight--;
      return '';
    });
    const project = store.create({ name: 'P' });
    const results = await new AgentLauncher(store, runner, FAST).launchMany([
      { sessionId: 'A', workingDirectory: home, label: 'api', prompt: 'brief A', projectId: project.id },
      { sessionId: 'B', workingDirectory: home, label: 'web', prompt: 'brief B', projectId: project.id },
      { sessionId: 'C', workingDirectory: home, label: 'db', prompt: 'brief C', projectId: project.id },
    ]);
    expect(maxInFlight).toBe(3);
    expect(results.every(r => r.ok)).toBe(true);
    expect(store.get(project.id)!.sessions.map(s => s.label).sort()).toEqual(['api', 'db', 'web']);
    expect(readFileSync(okOf(results[1]).briefPath!, 'utf8')).toBe('brief B\n');
  });

  test('rejects duplicate sessions and labels in a batch, launching the rest', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const project = store.create({ name: 'P' });
    const results = await new AgentLauncher(store, runner, FAST).launchMany([
      { sessionId: 'A', workingDirectory: home, label: 'api', projectId: project.id },
      { sessionId: 'B', workingDirectory: home, label: 'API', projectId: project.id },
      { sessionId: 'C', workingDirectory: home, label: 'x' },
      { sessionId: 'C', workingDirectory: home, label: 'y' },
      { sessionId: 'D', workingDirectory: home, label: 'ok' },
      { sessionId: 'E', workingDirectory: join(home, 'missing'), label: 'bad' },
    ]);
    expect(results.map(r => r.ok)).toEqual([false, false, false, false, true, false]);
    expect(errOf(results[0])).toContain('label "api" appears more than once');
    expect(errOf(results[2])).toContain('same sessionId appears more than once');
    expect(errOf(results[5])).toContain('does not exist');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  test('rejects a label already used by another session in the project', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const project = store.create({ name: 'P' });
    store.addSession(project.id, { sessionId: 'OLD', label: 'api' });
    await expect(new AgentLauncher(store, runner, FAST).launch({ sessionId: 'NEW', workingDirectory: home, label: 'api', projectId: project.id }))
      .rejects.toThrow('already used');
    // Relaunching in the same session with its own label is fine.
    await new AgentLauncher(store, runner, FAST).launch({ sessionId: 'OLD', workingDirectory: home, label: 'api', projectId: project.id });
  });
});

describe('brief placeholders', () => {
  // Not every placeholder has a value here, on purpose.
  const values = { label: 'p2', sessionId: 'S-2', projectId: 'guess-game', projectName: 'Guess Game', workingDirectory: '/w' } as Parameters<typeof renderBrief>[1];

  test('renderBrief fills known placeholders and ignores briefs without any', () => {
    expect(renderBrief('You are {{label}} in {{ projectName }} ({{projectId}}) at {{workingDirectory}}, pane {{sessionId}}.', values))
      .toBe('You are p2 in Guess Game (guess-game) at /w, pane S-2.');
    expect(renderBrief('no placeholders here', values)).toBeNull();
  });

  test('renderBrief rejects unknown placeholders', () => {
    expect(() => renderBrief('Hi {{lable}} and {{name}}', values)).toThrow('Unknown placeholder(s) in brief: {{lable}}, {{name}}');
  });

  test('a shared promptFile with {{label}} gives each agent its own filled-in brief', async () => {
    const runner = jest.fn(async (script: string) => READ_SCRIPT.test(script) ? '  ? for shortcuts' : '');
    const project = store.create({ name: 'Guess Game' });
    const shared = join(home, 'rules.md');
    writeFileSync(shared, 'You are player {{label}}. Write your number to secret-{{label}}.txt\n');
    const results = await new AgentLauncher(store, runner, FAST).launchMany(['p1', 'p2', 'p3'].map((label, i) => ({
      sessionId: `S-${i + 1}`, workingDirectory: home, label, projectId: project.id, promptFile: shared,
    })));
    expect(results.every(r => r.ok)).toBe(true);
    const briefs = results.map(r => readFileSync(okOf(r).briefPath!, 'utf8'));
    expect(briefs).toEqual([
      'You are player p1. Write your number to secret-p1.txt\n',
      'You are player p2. Write your number to secret-p2.txt\n',
      'You are player p3. Write your number to secret-p3.txt\n',
    ]);
    expect(results.every(r => okOf(r).templated && okOf(r).briefPath !== shared)).toBe(true);
    // The shared file itself is untouched.
    expect(readFileSync(shared, 'utf8')).toContain('{{label}}');
  });

  test('a shared promptFile without placeholders is still used as is', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const shared = join(home, 'plain.md');
    writeFileSync(shared, 'same for everyone\n');
    const result = await new AgentLauncher(store, runner, FAST).launch({ sessionId: 'A', workingDirectory: home, promptFile: shared });
    expect(result.briefPath).toBe(shared);
    expect(result.templated).toBeUndefined();
  });
});

describe('AgentLauncher brief delivery', () => {
  test('types the brief only once the Claude input box is ready, after a trust prompt', async () => {
    const home = mkdtempSync(join(tmpdir(), 'iterm-mcp-test-'));
    const store = new ProjectStore(home);
    const typed: string[] = [];
    let reads = 0;
    const runner = async (script: string) => {
      if (/return (my tailText\()?contents/.test(script)) {
        reads++;
        if (reads < 3) return 'Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No';
        return '│ > │\n  ? for shortcuts';
      }
      typed.push(script);
      return '';
    };
    const launcher = new AgentLauncher(store, runner, { timeoutMs: 2000, pollMs: 5, stableMs: 0 });
    await launcher.launch({ sessionId: 'D-1', workingDirectory: home, prompt: 'do it' });
    const launchTyped = typed.length;
    expect(typed.join('\n')).not.toContain('Your starting brief');
    await Promise.all(launcher.deliveries.values());
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(typed.length).toBeGreaterThan(launchTyped);
    expect(typed.slice(launchTyped).join('\n')).toContain('Your starting brief is in');
  });
});

describe('AgentLauncher brief delivery, as launch reports it', () => {
  const fx = (name: string) => readFileSync(new URL(`../../fixtures/${name}.txt`, import.meta.url), 'utf8');
  const launchWith = async (screen: string) => {
    const home = mkdtempSync(join(tmpdir(), 'iterm-mcp-test-'));
    const runner = async (script: string) => READ_SCRIPT.test(script) ? screen : '';
    const launcher = new AgentLauncher(new ProjectStore(home), runner, { timeoutMs: 600, claudeStartMs: 150, pollMs: 5, stableMs: 0 });
    const [r] = await launcher.launchMany([{ sessionId: 'D-1', workingDirectory: home, prompt: 'do it' }]);
    await Promise.all(launcher.deliveries.values());
    return r;
  };

  test('a Claude Code 2.1.337 pane at its input box takes the brief: ok', async () => {
    const r = await launchWith(fx('claude-2.1.337-ready-accept-edits'));
    expect(r).toMatchObject({ ok: true, result: { briefSubmitted: true } });
  });

  test('the new trust question is recognised: ok, with a warning that the user has to answer it', async () => {
    const r: any = await launchWith(fx('claude-2.1.337-trust-prompt'));
    expect(r.ok).toBe(true);
    expect(r.result.briefSubmitted).toBe(false);
    expect(r.result.warning).toMatch(/waiting on a prompt/);
    expect(r.result.warning).toMatch(/Quick safety check/);
  });

  test('a permission prompt over the pane is a prompt too', async () => {
    const r: any = await launchWith(fx('claude-2.1.337-permission-read'));
    expect(r.ok).toBe(true);
    expect(r.result.warning).toMatch(/waiting on a prompt/);
  });

  test('a pane showing neither the input box nor a known prompt is reported unsent, not ok', async () => {
    const r: any = await launchWith('Some dialog nobody has heard of\n  Press any key');
    expect(r).toMatchObject({ ok: false, launched: true, state: 'unsent' });
    expect(r.error).toMatch(/neither its input box nor a prompt/);
  });
});
