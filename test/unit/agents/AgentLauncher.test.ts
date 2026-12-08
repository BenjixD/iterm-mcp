import { describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AgentLauncher from '../../../src/agents/AgentLauncher.js';
import ProjectStore from '../../../src/projects/ProjectStore.js';

const fixture = (name: string) => readFileSync(new URL(`../../fixtures/${name}.txt`, import.meta.url), 'utf8');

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

import { resolveAgentCommand } from '../../../src/agents/AgentLauncher.js';
import {
  agentKindOf, agentKindOfProcess, choosesModel, claudeModelName, detectOrchestratorAgent, opencodeModelRef, processAncestors, resolveWorkerModel,
} from '../../../src/agents/AgentKind.js';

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
  test('processAncestors finds this process\'s parents', () => {
    const chain = processAncestors();
    expect(chain.length).toBeGreaterThan(0);
    expect(chain[0].pid).toBe(process.ppid);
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

import { claudeReadyForInput, briefMessage } from '../../../src/agents/AgentLauncher.js';

describe('claudeReadyForInput', () => {
  test('false at a trust dialog', () => {
    expect(claudeReadyForInput('Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No')).toBe(false);
  });
  test('false at a plain shell prompt', () => {
    expect(claudeReadyForInput('~/repo ❯ claude --name x')).toBe(false);
  });
  test('true at the Claude input box', () => {
    expect(claudeReadyForInput('╭──────╮\n│ > │\n╰──────╯\n  ? for shortcuts')).toBe(true);
  });
  test('true at the real Claude Code 2.1.337 input box (accept edits footer, effort line)', () => {
    expect(claudeReadyForInput(fixture('claude-2.1.337-ready-accept-edits'))).toBe(true);
    expect(claudeReadyForInput('  ▝▝   ▝▝   ~/repo\n                  ◐ medium · /effort\n────── name ─\n❯ Try "x"\n──────')).toBe(true);
  });
  test('false at the real 2.1.337 trust question and at a permission prompt', () => {
    expect(claudeReadyForInput(fixture('claude-2.1.337-trust-prompt'))).toBe(false);
    expect(claudeReadyForInput(fixture('claude-2.1.337-permission-read'))).toBe(false);
  });
  test('brief message points at the file', () => {
    expect(briefMessage('/b.md')).toContain('/b.md');
  });
});

import { checkOpencodeModel } from '../../../src/agents/AgentKind.js';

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

describe('pane reads while an agent starts', () => {
  test('checkOpencodeStart reads only the bottom of the pane, not its scrollback', async () => {
    const scripts: string[] = [];
    const runner = async (script: string) => { scripts.push(script); return ''; };
    const launcher = new AgentLauncher(new ProjectStore('/nonexistent'), runner, { timeoutMs: 30, pollMs: 5 });
    await launcher.checkOpencodeStart('PANE-1');
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.every(s => s.includes('return my tailText(contents, 200)'))).toBe(true);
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
