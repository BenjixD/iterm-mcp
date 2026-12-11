import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AgentLauncher from '../../../src/agents/AgentLauncher.js';
import { createSessionBody } from '../../../src/agents/opencodeApi.js';
import { nameOrchestrator } from '../../../src/agents/orchestratorName.js';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';

const FAST = { timeoutMs: 30, pollMs: 5, stableMs: 0 };

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-names-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const paneNames = (runner: jest.Mock<RunAppleScript>) =>
  runner.mock.calls.map(call => call[0].match(/set name to "([^"]*)"/)?.[1]).filter((n): n is string => n !== undefined);

describe('worker names at launch', () => {
  test('Claude: the pane and --name carry "<Kind>: <label> · <project>", and the member keeps its kind', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    store.create({ name: 'Self-improve iterm-mcp' });
    const result = await new AgentLauncher(store, runner, FAST).launch({ sessionId: 'A', workingDirectory: home, command: 'claude', projectId: 'self-improve-iterm-mcp', label: 'coder-api' });
    expect(result.sessionName).toBe('Developer: coder-api · Self-improve iterm-mcp');
    expect(paneNames(runner)).toEqual(['Developer: coder-api · Self-improve iterm-mcp']);
    expect(result.commandLine).toContain(`--name 'Developer: coder-api · Self-improve iterm-mcp'`);
    expect(store.get('self-improve-iterm-mcp')!.sessions[0].roleKind).toBe('developer');
  });

  test('a kind given by the caller beats the guess; none at all reads Worker', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    store.create({ name: 'Team' });
    const launcher = new AgentLauncher(store, runner, FAST);
    const explicit = await launcher.launch({ sessionId: 'A', workingDirectory: home, command: 'claude', projectId: 'team', label: 'coder-api', roleKind: 'watcher' });
    expect(explicit.sessionName).toBe('Watcher: coder-api · Team');
    const guessed = await launcher.launch({ sessionId: 'B', workingDirectory: home, command: 'claude', projectId: 'team', label: 'x', role: 'Reviews the coders\' PRs' });
    expect(guessed.sessionName).toBe('Reviewer: x · Team');
    const plain = await launcher.launch({ sessionId: 'C', workingDirectory: home, command: 'claude', projectId: 'team', label: 'api' });
    expect(plain.sessionName).toBe('Worker: api · Team');
    expect(store.get('team')!.sessions.find(s => s.sessionId === 'C')!.roleKind).toBeUndefined();
  });

  test('outside a project the name has no project part', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const result = await new AgentLauncher(store, runner, FAST).launch({ sessionId: 'A', workingDirectory: home, command: 'claude', label: 'research-1' });
    expect(result.sessionName).toBe('Research: research-1');
  });

  test('opencode: the session is created with the name as its title', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const createSession = jest.fn(async (..._args: unknown[]) => {});
    store.create({ name: 'Team' });
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: createSession as never, listModels: async () => [] });
    const result = await launcher.launch({ sessionId: 'A', workingDirectory: home, command: 'opencode', projectId: 'team', label: 'review-pr' });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0][2]).toEqual({ providerID: 'anthropic', id: 'claude-sonnet-5-5' });
    expect(createSession.mock.calls[0][3]).toBe('Reviewer: review-pr · Team');
    expect(paneNames(runner)).toEqual(['Reviewer: review-pr · Team']);
    expect(result.sessionName).toBe('Reviewer: review-pr · Team');
  });

  test('opencode on its own default model: the session is still created, with the title and no model', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const createSession = jest.fn(async (..._args: unknown[]) => {});
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: createSession as never, listModels: async () => [] });
    await launcher.launch({ sessionId: 'A', workingDirectory: home, command: 'opencode', label: 'coder-x', model: 'default' });
    expect(createSession.mock.calls.map(c => c.slice(2))).toEqual([[undefined, 'Developer: coder-x']]);
  });

  test('opencode: if the model cannot be set, the session is created again with just its title', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const createSession = jest.fn(async (_id: string, _dir: string, model?: object, _title?: string) => { if (model) throw new Error('unknown model'); });
    const launcher = new AgentLauncher(store, runner, FAST, { createSession, listModels: async () => [] });
    const result = await launcher.launch({ sessionId: 'A', workingDirectory: home, command: 'opencode', label: 'coder-x', model: 'claude-sonnet-5-5' });
    expect(result.warning).toMatch(/Could not set the model to claude-sonnet-5-5/);
    expect(createSession.mock.calls.map(c => [c[2] !== undefined, c[3]])).toEqual([[true, 'Developer: coder-x'], [false, 'Developer: coder-x']]);
  });

  test('a title that cannot be set does not fail the launch', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, FAST, { createSession: async () => { throw new Error('opencode is down'); }, listModels: async () => [] });
    await expect(launcher.launch({ sessionId: 'A', workingDirectory: home, command: 'opencode', label: 'coder-x' })).resolves.toMatchObject({ sessionName: 'Developer: coder-x' });
  });

  test('relaunch gives the same name, even if the label no longer shows the kind', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    store.create({ name: 'Team' });
    const launcher = new AgentLauncher(store, runner, FAST, { agentRunning: async () => false });
    const first = await launcher.launch({ sessionId: 'A', workingDirectory: home, command: 'claude', projectId: 'team', label: 'coder-api' });
    const again = await launcher.relaunch({ sessionId: 'A' });
    expect(again.sessionName).toBe(first.sessionName);
    const relabelled = await launcher.relaunch({ sessionId: 'A', label: 'api-v2' });
    expect(relabelled.sessionName).toBe('Developer: api-v2 · Team');
    expect(paneNames(runner).slice(0, 2)).toEqual(['Developer: coder-api · Team', 'Developer: coder-api · Team']);
  });
});

describe('createSessionBody', () => {
  test('carries the title only when there is one', () => {
    const model = { providerID: 'anthropic', id: 'claude-sonnet-5-5' };
    expect(createSessionBody('ses_1', '/r', model, 'Developer: a · P')).toEqual({ id: 'ses_1', model, location: { directory: '/r' }, title: 'Developer: a · P' });
    expect(createSessionBody('ses_1', '/r', model)).toEqual({ id: 'ses_1', model, location: { directory: '/r' } });
  });
});

describe('nameOrchestrator', () => {
  const deps = () => ({ renamePane: jest.fn(async (_id: string, _title: string) => {}), renameSession: jest.fn(async (_id: string, _title: string) => {}) });

  test('an opencode orchestrator: pane and session are renamed once', async () => {
    const project = store.create({ name: 'Self-improve iterm-mcp', orchestratorSessionId: 'ORCH', orchestratorAgentSessionId: 'ses_o' });
    const naming = deps();
    const done = await nameOrchestrator(project, store, naming);
    expect(done).toEqual({ name: 'Orchestrator: Self-improve iterm-mcp', pane: true, session: true });
    expect(naming.renamePane).toHaveBeenCalledWith('ORCH', 'Orchestrator: Self-improve iterm-mcp');
    expect(naming.renameSession).toHaveBeenCalledWith('ses_o', 'Orchestrator: Self-improve iterm-mcp');
    expect(store.get(project.id)!.orchestratorNamed).toBe(true);
    // The next call sees the mark and leaves a name the user may have changed since.
    expect(await nameOrchestrator(store.get(project.id)!, store, naming)).toBeUndefined();
    expect(naming.renamePane).toHaveBeenCalledTimes(1);
  });

  test('a Claude orchestrator has no agent session id: only the pane is renamed', async () => {
    const project = store.create({ name: 'Team', orchestratorSessionId: 'ORCH' });
    const naming = deps();
    expect(await nameOrchestrator(project, store, naming)).toEqual({ name: 'Orchestrator: Team', pane: true, session: false });
    expect(naming.renameSession).not.toHaveBeenCalled();
    expect(store.get(project.id)!.orchestratorNamed).toBe(true);
  });

  test('a failed session rename is tried again next time; failures never throw', async () => {
    const project = store.create({ name: 'Team', orchestratorSessionId: 'ORCH', orchestratorAgentSessionId: 'ses_o' });
    const naming = deps();
    naming.renameSession.mockRejectedValueOnce(new Error('opencode is down'));
    expect(await nameOrchestrator(project, store, naming)).toEqual({ name: 'Orchestrator: Team', pane: true, session: false });
    expect(store.get(project.id)!.orchestratorNamed).toBeUndefined();
    expect(await nameOrchestrator(store.get(project.id)!, store, naming)).toMatchObject({ pane: true, session: true });
    expect(store.get(project.id)!.orchestratorNamed).toBe(true);
  });

  test('a project with no known orchestrator pane or session is left alone', async () => {
    const project = store.create({ name: 'Team' });
    const naming = deps();
    expect(await nameOrchestrator(project, store, naming)).toBeUndefined();
    expect(naming.renamePane).not.toHaveBeenCalled();
    expect(store.get(project.id)!.orchestratorNamed).toBeUndefined();
  });
});
