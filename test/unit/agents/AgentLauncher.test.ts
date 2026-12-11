import { describe, expect, jest, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AgentLauncher from '../../../src/agents/AgentLauncher.js';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';
import { shellQuote, stopHookSettings } from '../../../src/agents/commandLine.js';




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

/** Claude is started with a conversation id of its own choosing, so a retired worker can be resumed; it differs per launch. */
const withoutSessionId = (commandLine: string) => commandLine.replace(/ --session-id '[0-9a-f-]{36}'/, '');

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
  test('writes the brief, types the command, names the pane and registers the session', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const project = store.create({ name: 'Big Thing' });
    const launcher = new AgentLauncher(store, runner, FAST);

    const prompt = 'Line one with "quotes" and $HOME and `ticks`\nLine two with it\'s';
    const result = await launcher.launch({
      sessionId: 'ABC-1',
      workingDirectory: home,
      brief: prompt,
      label: 'API Auth',
      projectId: project.id,
      extraArgs: '--permission-mode plan',
    });

    expect(result.briefPath).toBe(join(home, 'projects', 'big-thing', 'briefs', 'api-auth--abc-1.md'));
    expect(readFileSync(result.briefPath!, 'utf8')).toBe(prompt + '\n');
    expect(withoutSessionId(result.commandLine)).toBe(
      `cd '${home}' && claude --model 'claude-sonnet-5-5' --name 'Worker: API Auth · Big Thing' --add-dir '${join(home, 'projects', 'big-thing')}' --permission-mode plan`
    );

    const [rename, typeCommand] = runner.mock.calls.map(call => call[0]);
    expect(rename).toContain('if (item si of sessionIds) is "ABC-1" then');
    expect(rename).toContain('set name to "Worker: API Auth · Big Thing"');
    expect(typeCommand).toContain('write text (ASCII character 13) newline NO');
    const script = `${rename}\n${typeCommand}`;
    // The brief is not on the command line; it is typed once the agent is ready.
    expect(script).not.toContain('$(cat');

    expect(store.get(project.id)!.sessions[0]).toMatchObject({
      sessionId: 'ABC-1', label: 'API Auth', kind: 'agent', workingDirectory: home, briefPath: result.briefPath,
    });
  });

  describe('the stop hook of a project worker', () => {
    const stopHookFor = (hookHome: string, projectId: string, label: string) => ({ command: '/bin/node', args: ['/x/a2a/stopHook.js', hookHome, projectId, label] });
    const opencode = { createSession: async () => {}, listModels: async () => [] };
    const launch = async (extra: Record<string, unknown> = {}, hookFor: typeof stopHookFor | undefined = stopHookFor) => {
      const project = store.create({ name: 'Team' });
      const launcher = new AgentLauncher(store, jest.fn<RunAppleScript>().mockResolvedValue(''), FAST, opencode, hookFor);
      return launcher.launch({ sessionId: 'H1', workingDirectory: home, label: 'api', projectId: project.id, ...extra });
    };

    test('claude gets what the caller supplies through --settings, with the home, project and label', async () => {
      const { commandLine } = await launch();
      const settings = JSON.parse(/--settings '(.*?)'( |$)/.exec(commandLine)![1]);
      const [hook] = settings.hooks.Stop[0].hooks;
      expect(hook).toMatchObject({ type: 'command', command: '/bin/node', args: ['/x/a2a/stopHook.js', home, 'team', 'api'] });
      expect(withoutSessionId(commandLine)).toBe(`cd '${home}' && claude --model 'claude-sonnet-5-5' --name 'Worker: api · Team' --add-dir '${join(home, 'projects', 'team')}' --settings ${shellQuote(stopHookSettings({ command: hook.command, args: hook.args }))}`);
    });

    test('not for a worker outside a project, for opencode, or when the caller supplies none', async () => {
      const launcher = new AgentLauncher(store, jest.fn<RunAppleScript>().mockResolvedValue(''), FAST, opencode, stopHookFor);
      expect((await launcher.launch({ sessionId: 'H2', workingDirectory: home })).commandLine).not.toContain('--settings');
      expect((await launch({ sessionId: 'H3', command: 'opencode' })).commandLine).not.toContain('--settings');
      expect((await launch({ sessionId: 'H4', label: 'web' }, undefined)).commandLine).toContain('--settings');
      const none = new AgentLauncher(store, jest.fn<RunAppleScript>().mockResolvedValue(''), FAST, opencode);
      const project = store.create({ name: 'Other' });
      expect((await none.launch({ sessionId: 'H6', workingDirectory: home, label: 'web', projectId: project.id })).commandLine).not.toContain('--settings');
    });

    test("is left out when the caller's own --settings is in extraArgs", async () => {
      const { commandLine } = await launch({ sessionId: 'H5', extraArgs: '--settings /my/settings.json' });
      expect(commandLine.match(/--settings/g)).toHaveLength(1);
      expect(commandLine).toContain('--settings /my/settings.json');
    });
  });

  describe('an agent of a project that was given no brief', () => {
    const launchIn = async (extra: Record<string, unknown>) => {
      const project = store.create({ name: 'Backlog' });
      const result = await new AgentLauncher(store, jest.fn<RunAppleScript>().mockResolvedValue(''), FAST, { createSession: async () => {} })
        .launch({ sessionId: 'D1', workingDirectory: home, label: 'dev-launch', projectId: project.id, ...extra });
      return { project, result };
    };

    test('gets a default brief naming it, its role, the team file and its tasks, so it never starts at an empty input box', async () => {
      const { project, result } = await launchIn({ command: 'opencode', role: 'Fixes launch bugs' });
      const brief = readFileSync(result.briefPath!, 'utf8');
      expect(brief).toBe(`You are dev-launch on Backlog: Fixes launch bugs. Read ${store.teamFilePath(project.id)} first, then your tasks (task_list). You do your task. You don't hand work to other agents; if you need something from another member, tell the orchestrator.\n`);
      expect(result.commandLine).toContain(`--prompt "$(cat '${result.briefPath}')"`);
      expect(store.get(project.id)!.sessions[0].briefPath).toBe(result.briefPath);
    });

    test('leaves the role out when there is none', async () => {
      const { result } = await launchIn({ command: 'opencode' });
      expect(readFileSync(result.briefPath!, 'utf8')).toMatch(/^You are dev-launch on Backlog\. Read /);
    });

    test('keeps the brief it was given, and gets none outside a project or for an unknown command', async () => {
      const { result } = await launchIn({ command: 'opencode', brief: 'Do x.' });
      expect(readFileSync(result.briefPath!, 'utf8')).toBe('Do x.\n');
      const alone = await new AgentLauncher(store, jest.fn<RunAppleScript>().mockResolvedValue(''), FAST, { createSession: async () => {} })
        .launch({ sessionId: 'D2', workingDirectory: home, command: 'opencode' });
      expect(alone.briefPath).toBeUndefined();
      const { result: other } = await launchIn({ command: 'bash' });
      expect(other.briefPath).toBeUndefined();
    });
  });

  test('gives each pane its own brief file, even with the same default label', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST);
    const a = await launcher.launch({ sessionId: 'AAAA-1', workingDirectory: home, brief: 'brief A' });
    const b = await launcher.launch({ sessionId: 'BBBB-2', workingDirectory: home, brief: 'brief B' });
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
    const result = await launcher.launch({ sessionId: 'A', workingDirectory: home, briefFile: shared });
    expect(result.briefPath).toBe(shared);
    expect(result.briefDelivery).toBe('when-ready');
    expect(launcher.briefDelivery('A')).toBeInstanceOf(Promise);
    expect(launcher.briefDelivery('nobody')).toBeUndefined();
    expect(result.commandLine).not.toContain('$(cat');
    await expect(launcher.launch({ sessionId: 'B', workingDirectory: home, briefFile: join(home, 'nope.md') }))
      .rejects.toThrow('promptFile does not exist');
    await expect(launcher.launch({ sessionId: 'B', workingDirectory: home, briefFile: shared, brief: 'x' }))
      .rejects.toThrow('not both');
  });

  test('records an opencode agent\'s session id, with or without a project', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async () => {}, listModels: async () => [] });
    const solo = await launcher.launch({ sessionId: 'SOLO', workingDirectory: home, brief: 'hi', command: 'opencode' });
    expect(solo.agentSessionId).toMatch(/^ses_/);
    expect(solo.commandLine).toContain(`--session '${solo.agentSessionId}'`);
    expect(store.findAgent(solo.agentSessionId!)).toMatchObject({ sessionId: 'SOLO' });

    store.create({ name: 'Team' });
    const member = await launcher.launch({ sessionId: 'M', workingDirectory: home, brief: 'hi', command: 'opencode', projectId: 'team', label: 'm' });
    expect(store.findAgent(member.agentSessionId!)).toMatchObject({ sessionId: 'M', projectId: 'team', label: 'm' });
    expect(store.get('team')!.sessions[0].agentSessionId).toBe(member.agentSessionId);

    const claude = await launcher.launch({ sessionId: 'C', workingDirectory: home, command: 'claude' });
    expect(claude.agentSessionId).toBeUndefined();
  });

  test('workers get Claude Sonnet 5.5 unless told otherwise', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const created: Array<[string, string, object | undefined]> = [];
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async (id, dir, model) => { created.push([id, dir, model]); }, listModels: async () => [] });

    const c = await launcher.launch({ sessionId: 'C1', workingDirectory: home, command: 'claude' });
    expect(c.model).toBe('claude-sonnet-5-5');
    expect(c.commandLine).toContain(`claude --model 'claude-sonnet-5-5'`);

    const o = await launcher.launch({ sessionId: 'O1', workingDirectory: home, command: 'opencode', brief: 'hi' });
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
    const o = await launcher.launch({ sessionId: 'O2', workingDirectory: home, command: 'opencode', model: 'claude-sonnet-5-5' });
    expect(o.model).toBeUndefined();
    expect(o.warning).toMatch(/Could not set the model to claude-sonnet-5-5 \(unknown model\)/);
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

    const bad = await launcher(unavailable).launchMany([{ sessionId: 'U1', workingDirectory: home, command: 'opencode', brief: 'go', label: 'u1' }]);
    expect(bad[0]).toMatchObject({ ok: false, launched: true, state: 'model-unavailable', label: 'u1' });
    expect(errOf(bad[0])).toMatch(/unavailable/);

    const box = ['', '  ┃', '  ┃  go', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(60), '  …/r  ctrl+p commands'].join('\n');
    const unsent = await launcher(box).launch({ sessionId: 'U2', workingDirectory: home, command: 'opencode', brief: 'go' });
    expect(unsent.problem).toMatchObject({ state: 'unsent' });
    expect(unsent.briefSubmitted).toBe(false);

    const good = await launcher(done).launch({ sessionId: 'U3', workingDirectory: home, command: 'opencode', brief: 'go' });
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
    const first = await launcher.launch({ sessionId: 'R1', workingDirectory: home, command: 'opencode', brief: 'You are {{label}}', label: 'proxy', role: 'Owns the proxy', projectId: 'team' });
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
      { sessionId: 'A', workingDirectory: home, label: 'api', brief: 'brief A', projectId: project.id },
      { sessionId: 'B', workingDirectory: home, label: 'web', brief: 'brief B', projectId: project.id },
      { sessionId: 'C', workingDirectory: home, label: 'db', brief: 'brief C', projectId: project.id },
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
    expect(runner).toHaveBeenCalledTimes(2); // rename and type, for the one agent that launched
  });

  test('rejects a label already used by another session in the project', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const project = store.create({ name: 'P' });
    store.addMember(project.id, { sessionId: 'OLD', label: 'api' });
    await expect(new AgentLauncher(store, runner, FAST).launch({ sessionId: 'NEW', workingDirectory: home, label: 'api', projectId: project.id }))
      .rejects.toThrow('already used');
    // Relaunching in the same session with its own label is fine.
    await new AgentLauncher(store, runner, FAST).launch({ sessionId: 'OLD', workingDirectory: home, label: 'api', projectId: project.id });
  });
});

describe('brief placeholders', () => {
  test('a shared promptFile with {{label}} gives each agent its own filled-in brief', async () => {
    const runner = jest.fn(async (script: string) => READ_SCRIPT.test(script) ? '  ? for shortcuts' : '');
    const project = store.create({ name: 'Guess Game' });
    const shared = join(home, 'rules.md');
    writeFileSync(shared, 'You are player {{label}}. Write your number to secret-{{label}}.txt\n');
    const results = await new AgentLauncher(store, runner, FAST).launchMany(['p1', 'p2', 'p3'].map((label, i) => ({
      sessionId: `S-${i + 1}`, workingDirectory: home, label, projectId: project.id, briefFile: shared,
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
    const result = await new AgentLauncher(store, runner, FAST).launch({ sessionId: 'A', workingDirectory: home, briefFile: shared });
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
    await launcher.launch({ sessionId: 'D-1', workingDirectory: home, brief: 'do it' });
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
    const [r] = await launcher.launchMany([{ sessionId: 'D-1', workingDirectory: home, brief: 'do it' }]);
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
