// @ts-nocheck
import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore, { slugify, renderTeamFile } from '../../src/ProjectStore.js';
import { serverInstructions } from '../../src/instructions.js';
import { senderMarkFor, markMessage } from '../../src/Sender.js';
import AgentLauncher, { shellQuote, renderBrief } from '../../src/AgentLauncher.js';

const FAST = { timeoutMs: 30, pollMs: 5, stableMs: 0 };

// The launcher otherwise follows whichever agent is running the tests.
process.env.ITERM_MCP_AGENT_COMMAND = 'claude';
// Tests that need A2A turn it on themselves.
delete process.env.ITERM_MCP_A2A;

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
    expect(readFileSync(result.briefPath, 'utf8')).toBe(prompt + '\n');
    expect(result.commandLine).toBe(
      `cd '${home}' && claude --model 'claude-sonnet-5-5' --name 'Big Thing · API Auth' --add-dir '${join(home, 'projects', 'big-thing')}' --permission-mode plan`
    );

    const script = runner.mock.calls[0][0];
    expect(script).toContain('if (item si of paneIds) is "ABC-1" then');
    expect(script).toContain('set name to "Big Thing · API Auth"');
    expect(script).toContain('write text (ASCII character 13) newline NO');
    // The brief is not on the command line; it is typed once the agent is ready.
    expect(script).not.toContain('$(cat');

    expect(store.get(project.id).sessions[0]).toMatchObject({
      sessionId: 'ABC-1', label: 'API Auth', kind: 'agent', workingDirectory: home, briefPath: result.briefPath,
    });
  });

  test('gives each pane its own brief file, even with the same default label', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST);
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
    const launcher = new AgentLauncher(store, runner, FAST);
    const result = await launcher.launch({ sessionId: 'A', workingDirectory: home, promptFile: shared });
    expect(result.briefPath).toBe(shared);
    expect(result.briefDelivery).toBe('when-ready');
    expect(result.commandLine).not.toContain('$(cat');
    await expect(launcher.launch({ sessionId: 'B', workingDirectory: home, promptFile: join(home, 'nope.md') }))
      .rejects.toThrow('promptFile does not exist');
    await expect(launcher.launch({ sessionId: 'B', workingDirectory: home, promptFile: shared, prompt: 'x' }))
      .rejects.toThrow('not both');
  });

  test('records an opencode agent\'s session id, with or without a project', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async () => {}, listModels: async () => [] });
    const solo = await launcher.launch({ sessionId: 'SOLO', workingDirectory: home, prompt: 'hi', command: 'opencode' });
    expect(solo.agentSessionId).toMatch(/^ses_/);
    expect(solo.commandLine).toContain(`--session '${solo.agentSessionId}'`);
    expect(store.findAgent(solo.agentSessionId)).toMatchObject({ sessionId: 'SOLO' });

    store.create({ name: 'Team' });
    const member = await launcher.launch({ sessionId: 'M', workingDirectory: home, prompt: 'hi', command: 'opencode', projectId: 'team', label: 'm' });
    expect(store.findAgent(member.agentSessionId)).toMatchObject({ sessionId: 'M', projectId: 'team', label: 'm' });
    expect(store.get('team').sessions[0].agentSessionId).toBe(member.agentSessionId);

    const claude = await launcher.launch({ sessionId: 'C', workingDirectory: home, command: 'claude' });
    expect(claude.agentSessionId).toBeUndefined();
  });

  test('workers get Claude Sonnet 5.5 unless told otherwise', async () => {
    const runner = jest.fn().mockResolvedValue('');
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
    const runner = jest.fn().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async () => { throw new Error('unknown model'); }, listModels: async () => [] });
    const o = await launcher.launch({ sessionId: 'O2', workingDirectory: home, command: 'opencode', model: 'nope/x' });
    expect(o.model).toBeUndefined();
    expect(o.warning).toMatch(/Could not set the model to nope\/x \(unknown model\)/);
    expect(runner).toHaveBeenCalled();
  });

  test('opencode: a model not allowed in the directory fails before anything is typed', async () => {
    const runner = jest.fn().mockResolvedValue('');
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
    const unavailable = readFileSync(new URL('../fixtures/opencode-model-unavailable.txt', import.meta.url), 'utf8');
    const done = readFileSync(new URL('../fixtures/opencode-done-narrow.txt', import.meta.url), 'utf8');
    const fast = { ...FAST, timeoutMs: 2_000, unsentMs: 20 };
    const typed = (screen) => jest.fn(async (script) => /return (my tailText\()?contents/.test(script) ? screen : '');
    const launcher = (screen) => new AgentLauncher(store, typed(screen), fast, { createSession: async () => {}, listModels: async () => [] });

    const bad = await launcher(unavailable).launchMany([{ sessionId: 'U1', workingDirectory: home, command: 'opencode', prompt: 'go', label: 'u1' }]);
    expect(bad[0]).toMatchObject({ ok: false, launched: true, state: 'model-unavailable', label: 'u1' });
    expect(bad[0].error).toMatch(/unavailable/);

    const box = ['', '  ┃', '  ┃  go', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(60), '  …/r  ctrl+p commands'].join('\n');
    const unsent = await launcher(box).launch({ sessionId: 'U2', workingDirectory: home, command: 'opencode', prompt: 'go' });
    expect(unsent.problem).toMatchObject({ state: 'unsent' });
    expect(unsent.briefSubmitted).toBe(false);

    const good = await launcher(done).launch({ sessionId: 'U3', workingDirectory: home, command: 'opencode', prompt: 'go' });
    expect(good).toMatchObject({ briefSubmitted: true });
    expect(good.problem).toBeUndefined();
  });

  test('relaunch_agent: quits the old agent and restarts it with the same label, role and brief on a new model', async () => {
    const unavailable = readFileSync(new URL('../fixtures/opencode-model-unavailable.txt', import.meta.url), 'utf8');
    const done = readFileSync(new URL('../fixtures/opencode-done-narrow.txt', import.meta.url), 'utf8');
    store.create({ name: 'Team' });
    const fast = { ...FAST, timeoutMs: 2_000, unsentMs: 20 };
    let screen = unavailable;
    const scripts = [];
    const runner = jest.fn(async (script) => { scripts.push(script); return /return (my tailText\()?contents/.test(script) ? screen : ''; });
    let running = true;
    const deleted = [];
    const deps = {
      createSession: async () => {}, listModels: async () => [],
      deleteSession: async (id) => { deleted.push(id); },
      agentRunning: async () => running,
    };
    const launcher = new AgentLauncher(store, runner, fast, deps);
    const first = await launcher.launch({ sessionId: 'R1', workingDirectory: home, command: 'opencode', prompt: 'You are {{label}}', label: 'proxy', role: 'Owns the proxy', projectId: 'team' });
    expect(first.problem.state).toBe('model-unavailable');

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
    expect(readFileSync(first.briefPath, 'utf8')).toBe('You are proxy\n');
    const entry = store.get('team').sessions.find(s => s.sessionId === 'R1');
    expect(entry).toMatchObject({ label: 'proxy', role: 'Owns the proxy', agentSessionId: again.agentSessionId });
    expect(store.get('team').sessions).toHaveLength(1);
  });

  test('relaunch_agent needs a working directory for a pane outside any project', async () => {
    const launcher = new AgentLauncher(store, jest.fn().mockResolvedValue(''), FAST, { agentRunning: async () => false });
    await expect(launcher.relaunch({ sessionId: 'LOOSE' })).rejects.toThrow(/pass workingDirectory/);
  });

  test('retask_agent: a new brief and phase for a live worker, with its old STATUS line retired', async () => {
    store.create({ name: 'Team' });
    store.addSession('team', { sessionId: 'P1', label: 'planner', kind: 'agent', role: 'Writes the plan', workingDirectory: home });
    const screen = ['     The plan is in plans/x.md.', '     STATUS: done — plan is final', '', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(60), '  …/r  ctrl+p commands'].join('\n');
    const launcher = new AgentLauncher(store, jest.fn(async () => screen), FAST);
    await expect(launcher.retask({ sessionId: 'P1' })).rejects.toThrow(/prompt or promptFile/);
    const r = await launcher.retask({ sessionId: 'P1', prompt: 'You are {{label}}: now implement the plan.', role: 'Implements the plan' });
    expect(r).toMatchObject({ label: 'planner', projectId: 'team', phase: 2, retiredStatus: 'STATUS: done — plan is final' });
    expect(r.briefPath).toMatch(/briefs\/planner--p1--phase-2\.md$/);
    expect(readFileSync(r.briefPath, 'utf8')).toBe('You are planner: now implement the plan.\n');
    expect(r.message).toMatch(/New task \(phase 2\): read .*phase-2\.md.*last STATUS line no longer applies/);
    expect(store.get('team').sessions[0]).toMatchObject({ phase: 2, role: 'Implements the plan', briefPath: r.briefPath, retiredStatus: 'STATUS: done — plan is final' });
    const again = await launcher.retask({ sessionId: 'P1', prompt: 'Phase three.' });
    expect(again.phase).toBe(3);
  });

  test('starts without a brief or project and with a custom command', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const result = await new AgentLauncher(store, runner, FAST).launch({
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
      await expect(new AgentLauncher(store, runner, FAST).launch({ sessionId: 'OWN-1', workingDirectory: home }))
        .rejects.toThrow('Refusing to launch');
      expect(runner).not.toHaveBeenCalled();
    } finally {
      delete process.env.ITERM_SESSION_ID;
    }
  });

  test('rejects missing directories and unknown projects before touching iTerm', async () => {
    const runner = jest.fn();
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
    const runner = jest.fn(async () => {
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
    expect(store.get(project.id).sessions.map(s => s.label).sort()).toEqual(['api', 'db', 'web']);
    expect(readFileSync(results[1].result.briefPath, 'utf8')).toBe('brief B\n');
  });

  test('rejects duplicate sessions and labels in a batch, launching the rest', async () => {
    const runner = jest.fn().mockResolvedValue('');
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
    expect(results[0].error).toContain('label "api" appears more than once');
    expect(results[2].error).toContain('same sessionId appears more than once');
    expect(results[5].error).toContain('does not exist');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  test('rejects a label already used by another session in the project', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const project = store.create({ name: 'P' });
    store.addSession(project.id, { sessionId: 'OLD', label: 'api' });
    await expect(new AgentLauncher(store, runner, FAST).launch({ sessionId: 'NEW', workingDirectory: home, label: 'api', projectId: project.id }))
      .rejects.toThrow('already used');
    // Relaunching in the same session with its own label is fine.
    await new AgentLauncher(store, runner, FAST).launch({ sessionId: 'OLD', workingDirectory: home, label: 'api', projectId: project.id });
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
    const results = await new AgentLauncher(store, runner, FAST).launchMany(['p1', 'p2', 'p3'].map((label, i) => ({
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
    const result = await new AgentLauncher(store, runner, FAST).launch({ sessionId: 'A', workingDirectory: home, promptFile: shared });
    expect(result.briefPath).toBe(shared);
    expect(result.templated).toBeUndefined();
  });
});

describe('team file', () => {
  test('is written on create and kept in step with the team', async () => {
    const project = store.create({
      name: 'Billing v2', description: 'New billing', designDoc: '/d/billing.md',
      context: 'Use the v2 invoice schema.', orchestratorSessionId: 'ORCH-1',
    });
    const file = store.teamFilePath(project.id);
    expect(file).toBe(join(home, 'projects', 'billing-v2', 'TEAM.md'));
    let team = readFileSync(file, 'utf8');
    expect(team).toContain('# Billing v2 — team');
    expect(team).toContain('Use the v2 invoice schema.');
    expect(team).toContain('| orchestrator | Plans the work');
    expect(team).toContain('ORCH-1');
    expect(team).toContain('`[from orchestrator]`');
    expect(team).toContain('No `[from …]` marker: the user typed it directly');

    const runner = jest.fn().mockResolvedValue('');
    await new AgentLauncher(store, runner, FAST).launch({
      sessionId: 'W-1', workingDirectory: home, label: 'api', role: 'Owns the | invoice API', projectId: project.id,
    });
    store.setContext(project.id, 'Updated context.');
    team = readFileSync(file, 'utf8');
    expect(team).toContain('| api | Owns the \\| invoice API |');
    expect(team).toContain('Updated context.');
    expect(team).not.toContain('Use the v2 invoice schema.');

    store.removeSession(project.id, 'W-1');
    expect(readFileSync(file, 'utf8')).not.toContain('| api |');
  });

  test('briefs can point at the team file and the role', async () => {
    const project = store.create({ name: 'P' });
    const runner = jest.fn().mockResolvedValue('');
    const result = await new AgentLauncher(store, runner, FAST).launch({
      sessionId: 'W-1', workingDirectory: home, label: 'api', role: 'Owns the API', projectId: project.id,
      prompt: 'You are {{label}} ({{role}}). Read {{teamFile}} first.',
    });
    expect(readFileSync(result.briefPath, 'utf8')).toBe(`You are api (Owns the API). Read ${store.teamFilePath(project.id)} first.\n`);
  });
});

describe('derived files are regenerated only where needed', () => {
  const dirOf = id => join(home, 'projects', id);
  const OLD = new Date('2020-01-01T00:00:00Z');

  test('a change to one project leaves the other projects\' files alone', () => {
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    rmSync(store.teamFilePath(b.id));
    rmSync(join(dirOf(b.id), 'context.json'));
    store.addSession(a.id, { sessionId: 'S1', label: 'api', kind: 'agent' });
    store.setContext(a.id, 'ctx');
    expect(existsSync(store.teamFilePath(b.id))).toBe(false);
    expect(existsSync(join(dirOf(b.id), 'context.json'))).toBe(false);
    expect(readFileSync(store.teamFilePath(a.id), 'utf8')).toContain('| api |');
  });

  test('moving a session regenerates both projects, deleting a project touches no other', () => {
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    store.addSession(a.id, { sessionId: 'S1', label: 'api', kind: 'agent' });
    expect(readFileSync(store.teamFilePath(a.id), 'utf8')).toContain('| api |');
    store.addSession(b.id, { sessionId: 'S1', label: 'api', kind: 'agent' });
    expect(readFileSync(store.teamFilePath(a.id), 'utf8')).not.toContain('| api |');
    expect(readFileSync(store.teamFilePath(b.id), 'utf8')).toContain('| api |');
    rmSync(store.teamFilePath(b.id));
    store.delete(a.id);
    expect(existsSync(store.teamFilePath(b.id))).toBe(false);
  });

  test('agent records change the registry only', () => {
    const p = store.create({ name: 'P' });
    rmSync(store.teamFilePath(p.id));
    rmSync(join(dirOf(p.id), 'context.json'));
    store.recordAgent({ agentSessionId: 'ses_1', sessionId: 'S1', projectId: p.id });
    expect(store.findAgent('ses_1')?.sessionId).toBe('S1');
    store.forgetAgentPanes(['S1']);
    expect(store.agents()).toEqual([]);
    expect(existsSync(store.teamFilePath(p.id))).toBe(false);
    expect(existsSync(join(dirOf(p.id), 'context.json'))).toBe(false);
  });

  test('TEAM.md is written only when its content changed', () => {
    const p = store.create({ name: 'P', context: 'same' });
    const file = store.teamFilePath(p.id);
    utimesSync(file, OLD, OLD);
    store.setContext(p.id, 'same');
    expect(statSync(file).mtimeMs).toBe(OLD.getTime());
    store.setContext(p.id, 'different');
    expect(statSync(file).mtimeMs).toBeGreaterThan(OLD.getTime());
    expect(readFileSync(file, 'utf8')).toContain('different');
  });

  test('a project loaded without a contextId gets its files written', () => {
    const p = store.create({ name: 'P' });
    const data = JSON.parse(readFileSync(join(home, 'projects.json'), 'utf8'));
    delete data.projects[0].contextId;
    writeFileSync(join(home, 'projects.json'), JSON.stringify(data));
    rmSync(join(dirOf(p.id), 'context.json'));
    const loaded = new ProjectStore(home).get(p.id);
    expect(JSON.parse(readFileSync(join(dirOf(p.id), 'context.json'), 'utf8')).contextId).toBe(loaded.contextId);
  });
});

describe('project contextId', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  test('every new project gets its own UUID, kept across loads', () => {
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    expect(a.contextId).toMatch(UUID);
    expect(b.contextId).toMatch(UUID);
    expect(a.contextId).not.toBe(b.contextId);
    store.addSession(a.id, { sessionId: 'S1', label: 'x' });
    expect(new ProjectStore(home).get(a.id).contextId).toBe(a.contextId);
  });

  test('projects saved before it existed get one on load, saved and written out', () => {
    const old = { id: 'old', name: 'Old', createdAt: '2026-01-01T00:00:00.000Z', sessions: [{ sessionId: 'S1', label: 'p1', kind: 'agent', role: 'Does p1', addedAt: '' }] };
    const keeper = { id: 'new', name: 'New', contextId: '11111111-1111-4111-8111-111111111111', createdAt: '', sessions: [] };
    writeFileSync(join(home, 'projects.json'), JSON.stringify({ version: 1, projects: [old, keeper] }));

    const first = new ProjectStore(home).get('old');
    expect(first.contextId).toMatch(UUID);
    expect(new ProjectStore(home).get('old').contextId).toBe(first.contextId);
    expect(JSON.parse(readFileSync(join(home, 'projects.json'), 'utf8')).projects[0].contextId).toBe(first.contextId);
    expect(new ProjectStore(home).get('new').contextId).toBe('11111111-1111-4111-8111-111111111111');

    const context = JSON.parse(readFileSync(join(home, 'projects', 'old', 'context.json'), 'utf8'));
    expect(context.contextId).toBe(first.contextId);
    expect(existsSync(join(home, 'projects', 'old', 'agents', 'p1', 'agent-card.json'))).toBe(true);
    expect(readFileSync(join(home, 'projects', 'old', 'TEAM.md'), 'utf8')).toContain('## A2A');
  });
});

describe('team file in A2A form', () => {
  const dirOf = (id) => join(home, 'projects', id);

  test('the roster has a Skills column with skill names', () => {
    const project = store.create({ name: 'Billing', orchestratorSessionId: 'ORCH-1' });
    store.addSession(project.id, { sessionId: 'W-1', label: 'api', kind: 'agent', role: 'Owns the API', workingDirectory: '/r/api',
      skills: [{ name: 'API design', description: 'd' }, { name: 'Tests', description: 'd' }] });
    store.addSession(project.id, { sessionId: 'W-2', label: 'docs', kind: 'agent', role: 'Writes docs', workingDirectory: '/r/docs' });
    const team = readFileSync(store.teamFilePath(project.id), 'utf8');
    expect(team).toContain('| Member | Role | Skills | Works in | Session |\n| --- | --- | --- | --- | --- |');
    expect(team).toContain('| orchestrator | Plans the work, assigns tasks, answers questions and coordinates the team | orchestrator | — | ORCH-1 |');
    expect(team).toContain('| api | Owns the API | API design, Tests | /r/api | W-1 |');
    expect(team).toContain('| docs | Writes docs | docs | /r/docs | W-2 |');
  });

  test('an A2A section points at context.json and the cards as the machine-readable form', () => {
    const project = store.create({ name: 'Billing' });
    const team = readFileSync(store.teamFilePath(project.id), 'utf8');
    const section = team.slice(team.indexOf('## A2A'), team.indexOf('## Who is talking to you'));
    expect(section).toContain(join(dirOf(project.id), 'context.json'));
    expect(section).toContain(join(dirOf(project.id), 'agents') + '/<label>/agent-card.json');
    expect(section).toMatch(/machine-readable form/);
  });

  test('the context section is the context message text', () => {
    const project = store.create({ name: 'Billing', context: '  Use the v2 schema.  ' });
    const team = readFileSync(store.teamFilePath(project.id), 'utf8');
    expect(team).toContain('## Context\n\nUse the v2 schema.\n\n## Team');
    store.setContext(project.id, '');
    expect(readFileSync(store.teamFilePath(project.id), 'utf8')).toContain('_The orchestrator has not written any shared context yet._');
  });

  const fixture = (name) => readFileSync(new URL(`../fixtures/${name}.md`, import.meta.url), 'utf8');
  const rules = (text) => text.slice(text.indexOf('## Who is talking to you'));
  const withOrch = { id: 'p', name: 'P', createdAt: '', sessions: [], orchestratorSessionId: 'ORCH-1' } as any;
  const noOrch = { id: 'p', name: 'P', createdAt: '', sessions: [] } as any;

  test('the rules are word for word what they were, with and without A2A', () => {
    expect(rules(renderTeamFile(withOrch, '/t/TEAM.md', false))).toBe(fixture('team-rules-requests'));
    expect(rules(renderTeamFile(noOrch, '/t/TEAM.md', false))).toBe(fixture('team-rules-requests-no-orchestrator'));
    expect(rules(renderTeamFile(withOrch, '/t/TEAM.md', true))).toBe(fixture('team-rules-tasks'));
    expect(rules(renderTeamFile(noOrch, '/t/TEAM.md', true))).toBe(fixture('team-rules-tasks-no-orchestrator'));
  });

  test('the file on disk has the same rules', () => {
    const project = store.create({ name: 'P', orchestratorSessionId: 'ORCH-1' });
    const saved = process.env.ITERM_MCP_A2A;
    try {
      delete process.env.ITERM_MCP_A2A;
      store.setContext(project.id, 'x');
      expect(rules(readFileSync(store.teamFilePath(project.id), 'utf8'))).toBe(fixture('team-rules-requests'));
      process.env.ITERM_MCP_A2A = '1';
      store.setContext(project.id, 'y');
      expect(rules(readFileSync(store.teamFilePath(project.id), 'utf8'))).toBe(fixture('team-rules-tasks'));
    } finally {
      if (saved === undefined) delete process.env.ITERM_MCP_A2A; else process.env.ITERM_MCP_A2A = saved;
    }
  });

  test('cards go with their member', () => {
    const project = store.create({ name: 'P' });
    store.addSession(project.id, { sessionId: 'W-1', label: 'api', kind: 'agent' });
    expect(existsSync(join(dirOf('p'), 'agents', 'api', 'agent-card.json'))).toBe(true);
    store.removeSession(project.id, 'W-1');
    expect(existsSync(join(dirOf('p'), 'agents', 'api'))).toBe(false);
    expect(readFileSync(store.teamFilePath('p'), 'utf8')).not.toContain('| api |');
  });
});

describe('sender marks', () => {
  let project;
  beforeEach(() => {
    project = store.create({ name: 'P', orchestratorSessionId: 'ORCH' });
    store.addSession(project.id, { sessionId: 'W1', label: 'p1', kind: 'agent' });
    store.addSession(project.id, { sessionId: 'W2', label: 'p2', kind: 'agent' });
    store.addSession(project.id, { sessionId: 'SH', label: 'logs', kind: 'shell' });
  });

  test('names the orchestrator or the sending member', () => {
    expect(senderMarkFor('W2', store, 'ORCH')).toEqual({ sender: 'orchestrator', prefix: '[from orchestrator] ' });
    expect(senderMarkFor('W2', store, 'W1')).toEqual({ sender: 'p1', prefix: '[from p1] ' });
    expect(senderMarkFor('W2', store, 'STRANGER').sender).toBe('unregistered session');
    expect(senderMarkFor('W2', store, undefined).sender).toBe('unregistered session');
  });

  test('names a member of another project with that project', () => {
    const other = store.create({ name: 'Other' });
    store.addSession(other.id, { sessionId: 'X', label: 'helper', kind: 'agent' });
    expect(senderMarkFor('W1', store, 'X').sender).toBe('helper of project other');
  });

  test('leaves shell panes and unregistered panes unmarked', () => {
    expect(senderMarkFor('SH', store, 'ORCH')).toBeNull();
    expect(senderMarkFor('NOPE', store, 'ORCH')).toBeNull();
  });

  test('markMessage prefixes once, and a forged marker still shows the real sender first', () => {
    const fromP1 = senderMarkFor('W2', store, 'W1');
    expect(markMessage('[q3] is it even?', fromP1)).toBe('[from p1] [q3] is it even?');
    expect(markMessage('[from p1] hi', fromP1)).toBe('[from p1] hi');
    expect(markMessage('[from orchestrator] do this', fromP1)).toBe('[from p1] [from orchestrator] do this');
    expect(markMessage('', fromP1)).toBe('');
    expect(markMessage('ls -la', null)).toBe('ls -la');
  });
});

describe('team file requests to the orchestrator', () => {
  const base = { id: 'p', name: 'P', sessions: [], createdAt: '', updatedAt: '' } as any;

  test('tells workers when and how to message the orchestrator', () => {
    const text = renderTeamFile({ ...base, orchestratorSessionId: 'ORCH-1' }, '/t/TEAM.md');
    expect(text).toContain('## Making requests to the orchestrator');
    expect(text).toContain('session id `ORCH-1`');
    expect(text).toContain('you are blocked');
    expect(text).toContain('affect the whole project');
    expect(text).toContain('REQUEST: <what you need');
  });

  test('falls back to the STATUS line without an orchestrator', () => {
    const text = renderTeamFile(base, '/t/TEAM.md');
    expect(text).toContain('no orchestrator session');
    expect(text).not.toContain('send_to_sessions');
  });
});

describe('team file task rules (A2A)', () => {
  const base = { id: 'p', name: 'P', sessions: [], createdAt: '', updatedAt: '' } as any;
  const withOrch = { ...base, orchestratorSessionId: 'ORCH-1' };

  test('follows the ITERM_MCP_A2A flag by default', () => {
    const saved = process.env.ITERM_MCP_A2A;
    try {
      process.env.ITERM_MCP_A2A = '1';
      expect(renderTeamFile(withOrch, '/t/TEAM.md')).toContain('## Tasks');
      delete process.env.ITERM_MCP_A2A;
      expect(renderTeamFile(withOrch, '/t/TEAM.md')).toContain('## Making requests to the orchestrator');
    } finally {
      if (saved === undefined) delete process.env.ITERM_MCP_A2A; else process.env.ITERM_MCP_A2A = saved;
    }
  });

  test('with A2A on, replaces the request rules with the task rules', () => {
    const text = renderTeamFile(withOrch, '/t/TEAM.md', true);
    expect(text).not.toContain('## Making requests to the orchestrator');
    expect(text).not.toContain('REQUEST: <what you need');
    expect(text).not.toContain('send_to_sessions');
    expect(text).toContain('## Tasks');
    expect(text).toContain('task_get');
    expect(text).toContain('task_update(state: "working")');
    expect(text).toContain('state: "input-required"');
    expect(text).toContain('state: "completed"');
    expect(text).toContain('state: "failed"');
    expect(text).toContain('`task_send`');
    expect(text).toContain('A message without `T-n` is chat or the user');
    expect(text).toContain('`STATUS: done | blocked | needs-input');
  });

  test('with A2A on, says a message with a task id is a task', () => {
    const text = renderTeamFile(withOrch, '/t/TEAM.md', true);
    const talking = text.slice(text.indexOf('## Who is talking to you'), text.indexOf('## Tasks'));
    expect(talking).toContain('carries a task id (`T-n`)');
    expect(talking).toContain('is a task');
  });

  test('with A2A on and no orchestrator, outside requests go in the STATUS line', () => {
    const text = renderTeamFile(base, '/t/TEAM.md', true);
    expect(text).toContain('no orchestrator session');
    expect(text).toContain('## Tasks');
  });

  test('with A2A off, the file is the one without tasks', () => {
    const text = renderTeamFile(withOrch, '/t/TEAM.md', false);
    expect(text).toContain('## Making requests to the orchestrator');
    expect(text).toContain('REQUEST: <what you need');
    expect(text).not.toContain('## Tasks');
    expect(text).not.toContain('task_');
    expect(text).not.toContain('T-n');
  });
});

describe('server instructions', () => {
  test('mention the task tools only when A2A is on', () => {
    expect(serverInstructions({})).not.toContain('task_send');
    expect(serverInstructions({ ITERM_MCP_A2A: '1' })).toContain('task_send');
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
    await Promise.all(launcher.pendingDeliveries);
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(typed.length).toBeGreaterThan(launchTyped);
    expect(typed.slice(launchTyped).join('\n')).toContain('Your starting brief is in');
  });
});

describe('team file safety rules', () => {
  test('tells members never to print credential files', () => {
    const text = renderTeamFile({ id: 'p', name: 'P', createdAt: '', sessions: [] }, '/t/TEAM.md');
    expect(text).toMatch(/Never print secrets/);
    expect(text).toMatch(/\.yarnrc\.yml/);
  });
});
