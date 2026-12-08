import { describe, expect, jest, test } from '@jest/globals';
import type ProcessTracker from '../../../src/terminal/ProcessTracker.js';
import {
  agentKindOf, agentKindOfProcess, checkOpencodeModel, choosesModel, claudeModelName, detectOrchestratorAgent, opencodeModelRef, paneRunsAgent, resolveAgentCommand, resolveWorkerModel, ttyRunsOpencode,
} from '../../../src/agents/agentKind.js';

describe('worker models', () => {
  test('resolveWorkerModel: explicit, then env, then Sonnet 5.5; "default" means none', () => {
    expect(resolveWorkerModel(undefined, {})).toBe('claude-sonnet-5-5');
    expect(resolveWorkerModel(undefined, { ITERM_MCP_WORKER_MODEL: 'claude-opus-5-5' })).toBe('claude-opus-5-5');
    expect(resolveWorkerModel('haiku', { ITERM_MCP_WORKER_MODEL: 'claude-opus-5-5' })).toBe('haiku');
    expect(resolveWorkerModel('default', {})).toBeUndefined();
    expect(resolveWorkerModel(undefined, { ITERM_MCP_WORKER_MODEL: 'default' })).toBeUndefined();
  });
  test('one value works for both CLIs', () => {
    expect(claudeModelName('anthropic/claude-sonnet-5-5#high')).toBe('claude-sonnet-5-5');
    expect(claudeModelName('sonnet')).toBe('sonnet');
    expect(opencodeModelRef('claude-sonnet-5-5')).toEqual({ providerID: 'anthropic', id: 'claude-sonnet-5-5' });
    expect(opencodeModelRef('openrouter/anthropic/claude-sonnet-5.5#high'))
      .toEqual({ providerID: 'openrouter', id: 'anthropic/claude-sonnet-5.5', variant: 'high' });
  });
  test('choosesModel spots a model in extraArgs', () => {
    expect(choosesModel('--model x')).toBe(true);
    expect(choosesModel('--permission-mode plan -m x')).toBe(true);
    expect(choosesModel('--model=x')).toBe(true);
    expect(choosesModel('--models-dir x')).toBe(false);
    expect(choosesModel(undefined)).toBe(false);
  });
});

describe('agent detection', () => {
  test('agentKindOf reads the program name', () => {
    expect(agentKindOf('claude')).toBe('claude');
    expect(agentKindOf('/opt/bin/opencode')).toBe('opencode');
    expect(agentKindOf('bash')).toBeUndefined();
  });
  test('agentKindOfProcess recognises the CLIs', () => {
    expect(agentKindOfProcess('/Users/x/.local/bin/claude', '/Users/x/.local/bin/claude --resume')).toBe('claude');
    expect(agentKindOfProcess('node', 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js')).toBe('claude');
    // The desktop app's service lives under "Application Support": a space in the path.
    expect(agentKindOfProcess('/Users/x/Library/Application Support/ai.opencode.desktop/cli/2.4.4-arm64/opencode-cli',
      '/Users/x/Library/Application Support/ai.opencode.desktop/cli/2.4.4-arm64/opencode-cli serve --service')).toBe('opencode');
    expect(agentKindOfProcess('/bin/zsh', '/bin/zsh -l')).toBeUndefined();
  });
  const proc = (comm: string) => ({ pid: 0, ppid: 0, comm, args: comm });
  test('nearest agent ancestor wins over env', () => {
    const env = { CLAUDECODE: '1', OPENCODE: '1' };
    expect(detectOrchestratorAgent(env, () => [proc('/bin/zsh'), proc('opencode'), proc('claude')])).toBe('opencode');
    expect(detectOrchestratorAgent(env, () => [proc('claude'), proc('opencode')])).toBe('claude');
  });
  test('falls back to env markers', () => {
    const none = () => [proc('/bin/zsh')];
    expect(detectOrchestratorAgent({ OPENCODE: '1' }, none)).toBe('opencode');
    expect(detectOrchestratorAgent({ AI_AGENT: 'opencode' }, none)).toBe('opencode');
    expect(detectOrchestratorAgent({ CLAUDECODE: '1' }, () => { throw new Error('no ps'); })).toBe('claude');
    expect(detectOrchestratorAgent({}, none)).toBeUndefined();
  });
});

describe('checkOpencodeModel', () => {
  const available = ['google/gemini-3.8-flash', 'openrouter/~anthropic/claude-opus-latest', 'openrouter/anthropic/claude-opus-5', 'openrouter/anthropic/claude-opus-5.5', 'openrouter/anthropic/claude-sonnet-5.5'];
  test('an available model passes as is', () => {
    expect(checkOpencodeModel('google/gemini-3.8-flash', available)).toEqual({ ok: true, model: 'google/gemini-3.8-flash' });
  });
  test('the same model through another provider replaces it, keeping the variant', () => {
    expect(checkOpencodeModel('claude-opus-5-5#high', available)).toEqual({ ok: true, model: 'openrouter/anthropic/claude-opus-5.5#high', replaced: true });
  });
  test('otherwise suggests the same family, then anything available', () => {
    expect(checkOpencodeModel('anthropic/claude-opus-4-8', available)).toEqual({ ok: false, suggestions: ['openrouter/anthropic/claude-opus-5', 'openrouter/anthropic/claude-opus-5.5'] });
    expect(checkOpencodeModel('anthropic/claude-mythos-1', available)).toEqual({ ok: false, suggestions: ['openrouter/anthropic/claude-opus-5', 'openrouter/anthropic/claude-opus-5.5', 'openrouter/anthropic/claude-sonnet-5.5'] });
    expect(checkOpencodeModel('openai/gpt-9', available).ok).toBe(false);
    expect((checkOpencodeModel('openai/gpt-9', available) as any).suggestions[0]).toBe('google/gemini-3.8-flash');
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

describe('paneRunsAgent and ttyRunsOpencode, with processes on the tty', () => {
  const processes = (lines: string[]) => ({ commandsOnTty: async () => lines }) as unknown as ProcessTracker;
  const ttyRun = async () => '/dev/ttys003\n';

  test('an agent CLI on the tty counts, a plain shell does not', async () => {
    expect(await paneRunsAgent('P', ttyRun, processes(['-zsh', '/Users/me/.local/bin/claude --name x']))).toBe(true);
    expect(await paneRunsAgent('P', ttyRun, processes(['node /x/node_modules/@anthropic-ai/claude-code/cli.js']))).toBe(true);
    expect(await paneRunsAgent('P', ttyRun, processes(['-zsh', 'vim notes.md']))).toBe(false);
  });

  test('ttyRunsOpencode only recognises opencode', async () => {
    expect(await ttyRunsOpencode('/dev/ttys003', processes(['/opt/bin/opencode']))).toBe(true);
    expect(await ttyRunsOpencode('/dev/ttys003', processes(['claude']))).toBe(false);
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
