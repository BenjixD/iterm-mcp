import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AgentLauncher from '../../../src/agents/AgentLauncher.js';
import { type ApprovalPolicy, askingMode, bypassPromptSkipped, claudeApproval, listClaudePermissionModes, matchesItermMcp, opencodePermissions, parseModes } from '../../../src/agents/approval.js';
import { agentSessionExists } from '../../../src/agents/agentSessions.js';
import { buildCommandLine } from '../../../src/agents/commandLine.js';
import { createSessionBody, type PermissionRule, sameRules } from '../../../src/agents/opencodeApi.js';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import type { Project } from '../../../src/projects/index.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';

type Charter = NonNullable<Project['charter']>;

const external = (over: Partial<NonNullable<ApprovalPolicy['external']>> = {}): NonNullable<ApprovalPolicy['external']> =>
  ({ communicator: false, autoTools: [], autoGithub: false, tools: ['slack', 'atlassian'], read: [], ...over });

const policy = (mode: ApprovalPolicy['mode'], over: Partial<ApprovalPolicy> = {}): ApprovalPolicy => ({ mode, allowDirs: ['/p'], ...over });

describe('parseModes', () => {
  test('reads the mode names from claude --help', () => {
    const help = `  --permission-mode <mode>              Permission mode to use for the session\n                                        (choices: "acceptEdits", "auto",\n                                        "bypassPermissions", "manual",\n                                        "dontAsk", "plan")\n  --permission-prompts <target>   Who answers (choices: "host", "none")`;
    expect(parseModes(help)).toEqual(['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan']);
    expect(parseModes('nothing here')).toEqual([]);
  });

  test('the asking mode is manual, else default, else none', () => {
    expect(askingMode(['default', 'manual'])).toBe('manual');
    expect(askingMode(['default', 'plan'])).toBe('default');
    expect(askingMode(['plan'])).toBeUndefined();
    expect(askingMode([])).toBeUndefined();
  });
});

describe('what the server looks up', () => {
  test('a failed look at claude --help is tried again, a good one is kept', async () => {
    const help = '--permission-mode <mode> (choices: "manual", "plan")';
    const run = jest.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(help);
    expect(await listClaudePermissionModes(run)).toEqual([]);
    expect(await listClaudePermissionModes(run)).toEqual(['manual', 'plan']);
    expect(await listClaudePermissionModes(run)).toEqual(['manual', 'plan']);
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('the Bypass Permissions confirmation is skipped only if the settings say so', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iterm-mcp-settings-'));
    try {
      expect(bypassPromptSkipped(dir)).toBe(false);
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
      expect(bypassPromptSkipped(dir)).toBe(true);
      writeFileSync(join(dir, 'settings.json'), 'not json');
      expect(bypassPromptSkipped(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a server name that would also match the iterm-mcp tools is not denied', () => {
    expect(['slack', 'atlassian', 'github'].some(matchesItermMcp)).toBe(false);
    expect(['iterm', 'mcp', 'Iterm-MCP'].every(matchesItermMcp)).toBe(true);
  });
});

describe('claudeApproval', () => {
  test('approve-all and orchestrator-only bypass, and keep the team out of Slack and Atlassian', () => {
    for (const mode of ['approve-all', 'orchestrator-only'] as const) {
      expect(claudeApproval(policy(mode, { external: external() }), 'manual')).toEqual({
        permissionMode: 'bypassPermissions',
        allowedTools: [],
        disallowedTools: ['mcp__*slack*', 'mcp__*Slack*', 'mcp__*atlassian*', 'mcp__*Atlassian*', 'Bash(gh pr comment:*)', 'Bash(gh pr review:*)', 'Bash(gh issue:*)'],
      });
    }
  });

  test('without a charter there are no outside-posting rules', () => {
    expect(claudeApproval(policy('approve-all'), 'manual')).toEqual({ permissionMode: 'bypassPermissions', allowedTools: [], disallowedTools: [] });
  });

  test('everywhere asks, except for the iterm-mcp tools', () => {
    expect(claudeApproval(policy('everywhere'), 'manual')).toEqual({ permissionMode: 'manual', allowedTools: ['mcp__iterm-mcp__*'], disallowedTools: [] });
    expect(claudeApproval(policy('everywhere'), undefined)).toEqual({ allowedTools: ['mcp__iterm-mcp__*'], disallowedTools: [] });
  });

  test('the communicator is never bypassed, whatever the mode; it may write its drafts and run what the template lists', () => {
    const ask = claudeApproval(policy('approve-all', { external: external({ communicator: true, read: ['*search*', 'get_*'], draftsDir: '/h/projects/t/drafts' }) }), 'manual');
    expect(ask).toEqual({
      permissionMode: 'manual',
      allowedTools: ['mcp__iterm-mcp__*', 'Edit(///h/projects/t/drafts/**)', 'mcp__slack__*search*', 'mcp__slack__get_*', 'mcp__atlassian__*search*', 'mcp__atlassian__get_*'],
      disallowedTools: [],
    });
    expect(ask.permissionMode).not.toBe('bypassPermissions');
  });

  test('Claude: auto allows only the granted servers', () => {
    const slackOnly = claudeApproval(policy('approve-all', { external: external({ communicator: true, autoTools: ['slack'], read: ['*search*'] }) }), 'manual');
    expect(slackOnly.allowedTools).toEqual(['mcp__iterm-mcp__*', 'mcp__slack', 'mcp__atlassian__*search*']);
  });

  test('external: auto lets the communicator use the servers and GitHub comments without asking', () => {
    const auto = claudeApproval(policy('orchestrator-only', { external: external({ communicator: true, autoTools: ['slack', 'atlassian'], autoGithub: true }) }), 'manual');
    expect(auto.allowedTools).toEqual(['mcp__iterm-mcp__*', 'mcp__slack', 'mcp__atlassian', 'Bash(gh pr comment:*)', 'Bash(gh pr review:*)', 'Bash(gh issue:*)']);
    expect(auto.permissionMode).toBe('manual');
  });
});

describe('opencodePermissions', () => {
  const rule = (action: string, resource: string, effect: PermissionRule['effect']): PermissionRule => ({ action, resource, effect });

  test('approve-all and orchestrator-only allow everything, then deny the outside servers last', () => {
    expect(opencodePermissions(policy('approve-all'))).toEqual([rule('*', '*', 'allow')]);
    expect(opencodePermissions(policy('orchestrator-only', { external: external() }))).toEqual([
      rule('*', '*', 'allow'),
      rule('slack_*', '*', 'deny'), rule('atlassian_*', '*', 'deny'),
      rule('shell', 'gh pr comment*', 'ask'), rule('shell', 'gh pr review*', 'ask'), rule('shell', 'gh issue*', 'ask'),
    ]);
  });

  test('everywhere: asks first, then allows the team folders and iterm-mcp (last match wins)', () => {
    expect(opencodePermissions(policy('everywhere', { allowDirs: ['/p', '/w', '/r/.git'] }))).toEqual([
      rule('edit', '*', 'ask'), rule('shell', '*', 'ask'), rule('external_directory', '*', 'ask'),
      rule('external_directory', '/p/*', 'allow'), rule('external_directory', '/w/*', 'allow'), rule('external_directory', '/r/.git/*', 'allow'),
      rule('iterm-mcp_*', '*', 'allow'),
    ]);
  });

  test('the communicator asks for the outside servers, reads what is listed and writes its drafts', () => {
    const rules = opencodePermissions(policy('orchestrator-only', { external: external({ communicator: true, tools: ['slack'], read: ['*search*'], draftsDir: '/d' }) }));
    expect(rules).toEqual([
      rule('*', '*', 'allow'),
      rule('slack_*', '*', 'ask'), rule('slack_*search*', '*', 'allow'),
      rule('shell', 'gh pr comment*', 'ask'), rule('shell', 'gh pr review*', 'ask'), rule('shell', 'gh issue*', 'ask'),
      rule('edit', '/d/*', 'allow'), rule('external_directory', '/d/*', 'allow'),
    ]);
  });

  test('auto is per service: the servers and GitHub commands that were not granted still ask', () => {
    const rules = opencodePermissions(policy('approve-all', { external: external({ communicator: true, autoTools: ['slack'], tools: ['slack', 'atlassian'], read: ['*search*'] }) }));
    expect(rules).toEqual([
      rule('*', '*', 'allow'),
      rule('slack_*', '*', 'allow'),
      rule('atlassian_*', '*', 'ask'), rule('atlassian_*search*', '*', 'allow'),
      rule('shell', 'gh pr comment*', 'ask'), rule('shell', 'gh pr review*', 'ask'), rule('shell', 'gh issue*', 'ask'),
    ]);
    const granted = opencodePermissions(policy('approve-all', { external: external({ communicator: true, autoTools: ['slack'], autoGithub: true, tools: ['slack'] }) }));
    expect(granted).toEqual([rule('*', '*', 'allow'), rule('slack_*', '*', 'allow')]);
  });
});

describe('the command line', () => {
  const build = (extraArgs: string | undefined, approval = claudeApproval(policy('approve-all', { external: external({ tools: ['slack'] }) }), 'manual')) =>
    buildCommandLine({ workingDirectory: '/r', command: 'claude', extraArgs, approval, briefPath: '/b.md', env: {} });

  test('permission mode and tool rules come before the -- that ends the options', () => {
    expect(build(undefined)).toBe(
      `cd '/r' && claude --permission-mode 'bypassPermissions' --disallowedTools 'mcp__*slack*,mcp__*Slack*,Bash(gh pr comment:*),Bash(gh pr review:*),Bash(gh issue:*)' -- "$(cat '/b.md')"`,
    );
  });

  test('a permission mode the caller chose wins, but the outside-posting rules stay', () => {
    for (const extra of ['--permission-mode plan', '--dangerously-skip-permissions']) {
      const line = build(extra);
      expect(line).toContain(extra);
      expect(line).not.toContain('bypassPermissions');
      expect(line).toContain('--disallowedTools');
    }
  });

  test('the conversation id and --resume', () => {
    expect(buildCommandLine({ workingDirectory: '/r', command: 'claude', claudeSessionId: 'abc', env: {} })).toBe(`cd '/r' && claude --session-id 'abc'`);
    expect(buildCommandLine({ workingDirectory: '/r', command: 'claude', resumeId: 'abc', env: {} })).toBe(`cd '/r' && claude --resume 'abc'`);
    expect(buildCommandLine({ workingDirectory: '/r', command: 'claude', claudeSessionId: 'abc', extraArgs: '--continue', env: {} })).toBe(`cd '/r' && claude --continue`);
    // opencode resumes through --session, with no prompt
    expect(buildCommandLine({ workingDirectory: '/r', command: 'opencode', agentSessionId: 'ses_1', env: {} })).toBe(`cd '/r' && opencode --session 'ses_1'`);
  });

  test('opencode gets no claude flags', () => {
    expect(buildCommandLine({ workingDirectory: '/r', command: 'opencode', approval: { permissionMode: 'manual', allowedTools: ['x'], disallowedTools: ['y'] }, claudeSessionId: 'abc', env: {} })).toBe(`cd '/r' && opencode`);
  });
});

describe('agentSessionExists', () => {
  test('a Claude conversation exists when its file is under the config dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'iterm-mcp-claude-'));
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      mkdirSync(join(dir, 'projects', '-r'), { recursive: true });
      writeFileSync(join(dir, 'projects', '-r', 'abc.jsonl'), '{}\n');
      expect(await agentSessionExists('claude', 'abc')).toBe(true);
      expect(await agentSessionExists('claude', 'nope')).toBe(false);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createSessionBody and sameRules', () => {
  const rules: PermissionRule[] = [{ action: 'shell', resource: '*', effect: 'ask' }];

  test('the rules travel in the body only when there are some', () => {
    expect(createSessionBody('ses_1', '/r', undefined, undefined, rules)).toEqual({ id: 'ses_1', location: { directory: '/r' }, permissions: rules });
    expect(createSessionBody('ses_1', '/r', undefined, undefined, [])).toEqual({ id: 'ses_1', location: { directory: '/r' } });
  });

  test('a session that reports other rules is not accepted', () => {
    expect(sameRules(rules.map(r => ({ ...r })), rules)).toBe(true);
    expect(sameRules(undefined, rules)).toBe(false);
    expect(sameRules([], rules)).toBe(false);
    expect(sameRules([{ ...rules[0], effect: 'allow' }], rules)).toBe(false);
  });
});

describe('AgentLauncher with an approval mode', () => {
  let home: string;
  let store: ProjectStore;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'iterm-mcp-approval-'));
    store = new ProjectStore(home);
    process.env.ITERM_MCP_AGENT_COMMAND = 'claude';
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const FAST = { timeoutMs: 30, pollMs: 5, stableMs: 0 };
  const runner = () => jest.fn<RunAppleScript>().mockResolvedValue('');
  const modes = async () => ['acceptEdits', 'bypassPermissions', 'manual', 'plan'];
  const skipped = () => true;

  const charter = (over: Partial<Charter> = {}): Charter => ({
    template: 't', approval: 'orchestrator-only', retire: 'close', external: 'ask', externalTools: ['slack'], externalRead: ['*search*'], members: [], ...over,
  });
  const withCharter = (id: string, value: Charter) => {
    (store as unknown as { mutate: (change: (data: { projects: Array<{ id: string; charter?: Charter }> }, touch: (id: string) => void) => void) => void })
      .mutate((data, touch) => { data.projects.find(p => p.id === id)!.charter = value; touch(id); });
  };

  test('a Claude worker gets the mode and the outside rules, and the member records what was applied', async () => {
    store.create({ name: 'Team' });
    withCharter('team', charter());
    const launcher = new AgentLauncher(store, runner(), FAST, { claudeModes: modes, bypassSkipped: skipped });
    const result = await launcher.launch({ sessionId: 'C1', workingDirectory: home, label: 'coder-1', projectId: 'team', brief: 'go' });
    expect(result.commandLine).toContain(`--permission-mode 'bypassPermissions'`);
    expect(result.commandLine).toContain(`--disallowedTools 'mcp__*slack*,mcp__*Slack*,Bash(gh pr comment:*)`);
    expect(result.claudeSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.commandLine).toContain(`--session-id '${result.claudeSessionId}'`);
    expect(store.get('team')!.sessions[0]).toMatchObject({ model: 'claude-sonnet-5-5', command: 'claude', approval: 'orchestrator-only', claudeSessionId: result.claudeSessionId });
    expect(store.get('team')!.sessions[0].agentSessionId).toBeUndefined();
  });

  test('the entry\'s approval beats the charter\'s, and a worker outside any team mode gets none', async () => {
    store.create({ name: 'Team' });
    withCharter('team', charter());
    const launcher = new AgentLauncher(store, runner(), FAST, { claudeModes: modes, bypassSkipped: skipped });
    const asking = await launcher.launch({ sessionId: 'C2', workingDirectory: home, label: 'a', projectId: 'team', approval: 'everywhere' });
    expect(asking.commandLine).toContain(`--permission-mode 'manual' --allowedTools 'mcp__iterm-mcp__*'`);
    const plain = await launcher.launch({ sessionId: 'C3', workingDirectory: home, label: 'b' });
    expect(plain.commandLine).not.toMatch(/permission-mode|allowedTools|disallowedTools/);
  });

  test('a bypassing worker is warned about the one-time confirmation unless the settings skip it; one that cannot be asked about a mode says so', async () => {
    store.create({ name: 'Team' });
    withCharter('team', charter({ externalTools: ['slack', 'iterm'] }));
    const open = new AgentLauncher(store, runner(), FAST, { claudeModes: modes, bypassSkipped: () => false });
    const first = await open.launch({ sessionId: 'W1', workingDirectory: home, label: 'a', projectId: 'team' });
    expect(first.warning).toMatch(/one-time Bypass Permissions confirmation/);
    expect(first.commandLine).toContain('mcp__*slack*');
    expect(first.commandLine).not.toContain('mcp__*iterm*');
    const quiet = new AgentLauncher(store, runner(), FAST, { claudeModes: modes, bypassSkipped: skipped });
    expect((await quiet.launch({ sessionId: 'W2', workingDirectory: home, label: 'b', projectId: 'team' })).warning).toBeUndefined();
    const blind = new AgentLauncher(store, runner(), FAST, { claudeModes: async () => [], bypassSkipped: skipped });
    expect((await blind.launch({ sessionId: 'W3', workingDirectory: home, label: 'c', projectId: 'team', approval: 'everywhere' })).warning).toMatch(/which permission mode asks/);
  });

  test('external: auto counts per service, and only for a place granted', async () => {
    store.create({ name: 'Team' });
    const launcher = new AgentLauncher(store, runner(), FAST, { claudeModes: modes, bypassSkipped: skipped });
    const launchCommunicator = async (id: string, over: Partial<Charter>) => {
      withCharter('team', charter({ external: 'auto', externalTools: ['slack', 'atlassian'], ...over }));
      return (await launcher.launch({ sessionId: id, workingDirectory: home, label: id, projectId: 'team', roleKind: 'communicator' })).commandLine;
    };
    const none = await launchCommunicator('D1', {});
    expect(none).not.toMatch(/allowedTools '[^']*mcp__slack[,']/);
    expect(none).not.toContain('Bash(gh pr comment:*)');
    // "no DMs" and a modifier grant nothing
    const modifiers = await launchCommunicator('D2', { destinations: { slack: { dm: false }, jira: { may: ['comment'] } } });
    expect(modifiers).not.toMatch(/allowedTools '[^']*mcp__slack[,']/);
    const slackOnly = await launchCommunicator('D3', { destinations: { slack: { channels: ['#eng'] } } });
    expect(slackOnly).toMatch(/allowedTools '[^']*mcp__slack[,']/);
    expect(slackOnly).not.toMatch(/allowedTools '[^']*mcp__atlassian[,']/);
    expect(slackOnly).not.toContain('Bash(gh pr comment:*)');
    const jira = await launchCommunicator('D4', { destinations: { jira: { epic: 'ABC-1' }, github: { comments: true } } });
    expect(jira).toMatch(/allowedTools '[^']*mcp__atlassian[,']/);
    expect(jira).toContain('Bash(gh pr comment:*)');
  });

  test('the communicator asks and gets a drafts folder', async () => {
    store.create({ name: 'Team' });
    withCharter('team', charter());
    const launcher = new AgentLauncher(store, runner(), FAST, { claudeModes: modes, bypassSkipped: skipped });
    const result = await launcher.launch({ sessionId: 'C4', workingDirectory: home, label: 'communicator', projectId: 'team' });
    const drafts = join(home, 'projects', 'team', 'drafts');
    expect(existsSync(drafts)).toBe(true);
    expect(result.commandLine).toContain(`--permission-mode 'manual'`);
    expect(result.commandLine).not.toContain('bypassPermissions');
    expect(result.commandLine).toContain(`Edit(//${drafts}/**)`);
    expect(result.commandLine).toContain('mcp__slack__*search*');
    expect(result.commandLine).not.toContain('--disallowedTools');
  });

  test('relaunch starts the member the same way: model, agent, approval and worktree', async () => {
    store.create({ name: 'Team' });
    withCharter('team', charter());
    const created: unknown[][] = [];
    const launcher = new AgentLauncher(store, runner(), FAST, {
      agentRunning: async () => false, listModels: async () => ['openai/gpt-5.6-sol'], claudeModes: modes,
      createSession: async (...args: unknown[]) => { created.push(args); },
    });
    const worktree = { path: join(home, 'wt'), branch: 'team/r', repo: join(home, 'repo') };
    await launcher.launch({ sessionId: 'R1', workingDirectory: home, label: 'reviewer', projectId: 'team', command: 'opencode', model: 'openai/gpt-5.6-sol', approval: 'everywhere', worktree });
    const again = await launcher.relaunch({ sessionId: 'R1' });
    expect(again.model).toBe('openai/gpt-5.6-sol');
    expect(store.get('team')!.sessions[0]).toMatchObject({ command: 'opencode', model: 'openai/gpt-5.6-sol', approval: 'everywhere', worktree });
    expect(created).toHaveLength(2);
    expect(created[1][2]).toEqual({ providerID: 'openai', id: 'gpt-5.6-sol' });
    const rules = created[1][4] as PermissionRule[];
    expect(rules).toContainEqual({ action: 'external_directory', resource: `${worktree.repo}/.git/*`, effect: 'allow' });
    expect(rules).toContainEqual({ action: 'slack_*', resource: '*', effect: 'deny' });
    // explicit arguments still win
    expect((await launcher.relaunch({ sessionId: 'R1', model: 'default' })).model).toBeUndefined();
  });

  describe('opencode fails closed', () => {
    const fails = { createSession: async () => { throw new Error('service down'); }, listModels: async () => [] };

    test('with approval rules a failed session means no agent is started', async () => {
      store.create({ name: 'Team' });
      withCharter('team', charter({ approval: 'everywhere' }));
      const typed = runner();
      const launcher = new AgentLauncher(store, typed, FAST, fails);
      const outcome = (await launcher.launchMany([{ sessionId: 'O1', workingDirectory: home, label: 'w', projectId: 'team', command: 'opencode', model: 'claude-sonnet-5-5' }]))[0];
      expect(outcome).toMatchObject({ ok: false });
      expect(!outcome.ok && outcome.error).toMatch(/approval rules.*not starting the agent/);
      expect(typed).not.toHaveBeenCalled();
      expect(store.get('team')!.sessions).toHaveLength(0);
    });

    test('with approval rules and no model of its own the session is still required', async () => {
      store.create({ name: 'Team' });
      withCharter('team', charter());
      const launcher = new AgentLauncher(store, runner(), FAST, fails);
      await expect(launcher.launch({ sessionId: 'O2', workingDirectory: home, label: 'w', projectId: 'team', command: 'opencode', model: 'default' })).rejects.toThrow(/approval rules/);
    });

    test('a model other than the default is never replaced by opencode\'s own', async () => {
      const launcher = new AgentLauncher(store, runner(), FAST, fails);
      await expect(launcher.launch({ sessionId: 'O3', workingDirectory: home, command: 'opencode', model: 'openai/gpt-5.6-sol' })).rejects.toThrow(/openai\/gpt-5.6-sol.*not starting the agent/);
    });

    test('the default model without rules still falls back with a warning', async () => {
      const launcher = new AgentLauncher(store, runner(), FAST, fails);
      const result = await launcher.launch({ sessionId: 'O4', workingDirectory: home, command: 'opencode' });
      expect(result.warning).toMatch(/Could not set the model/);
    });

    test('the rules are sent with the model, in order', async () => {
      store.create({ name: 'Team' });
      withCharter('team', charter({ approval: 'approve-all' }));
      const created: unknown[][] = [];
      const launcher = new AgentLauncher(store, runner(), FAST, { listModels: async () => [], createSession: async (...args: unknown[]) => { created.push(args); } });
      await launcher.launch({ sessionId: 'O5', workingDirectory: home, label: 'w', projectId: 'team', command: 'opencode' });
      expect(created[0][4]).toEqual([
        { action: '*', resource: '*', effect: 'allow' },
        { action: 'slack_*', resource: '*', effect: 'deny' },
        { action: 'shell', resource: 'gh pr comment*', effect: 'ask' }, { action: 'shell', resource: 'gh pr review*', effect: 'ask' }, { action: 'shell', resource: 'gh issue*', effect: 'ask' },
      ]);
    });
  });

  describe('resume', () => {
    const resume = (agent: 'claude' | 'opencode', sessionId: string) => ({ agent, sessionId, retiredAt: '2026-12-11T00:00:00Z', summary: 'did it' });

    test('claude: --resume, no brief typed, the id kept on the member', async () => {
      store.create({ name: 'Team' });
      const typed = runner();
      const launcher = new AgentLauncher(store, typed, FAST, { sessionExists: async () => true });
      const result = await launcher.launch({ sessionId: 'S1', workingDirectory: home, label: 'coder-1', projectId: 'team', brief: 'ignored', resume: resume('claude', 'uuid-1') });
      expect(result.commandLine).toContain(`--resume 'uuid-1'`);
      expect(result.commandLine).not.toContain('--session-id');
      expect(result.briefPath).toBeUndefined();
      expect(result.briefDelivery).toBeUndefined();
      expect(store.get('team')!.sessions[0].claudeSessionId).toBe('uuid-1');
    });

    test('opencode: --session of the old session, which is not created again and gets no prompt', async () => {
      store.create({ name: 'Team' });
      const createSession = jest.fn(async () => {});
      const launcher = new AgentLauncher(store, runner(), FAST, { sessionExists: async () => true, createSession, listModels: async () => [] });
      const result = await launcher.launch({ sessionId: 'S2', workingDirectory: home, label: 'w', projectId: 'team', command: 'opencode', resume: resume('opencode', 'ses_old') });
      expect(result.commandLine).toContain(`--session 'ses_old'`);
      expect(result.commandLine).not.toContain('--prompt');
      expect(createSession).not.toHaveBeenCalled();
      expect(store.get('team')!.sessions[0].agentSessionId).toBe('ses_old');
    });

    test('a conversation that is gone, or on the other CLI, is refused with the reason', async () => {
      const typed = runner();
      const gone = new AgentLauncher(store, typed, FAST, { sessionExists: async () => false });
      await expect(gone.launch({ sessionId: 'S3', workingDirectory: home, resume: resume('claude', 'uuid-2') })).rejects.toThrow(/conversation uuid-2 is gone.*did it/);
      const other = new AgentLauncher(store, typed, FAST, { sessionExists: async () => true });
      await expect(other.launch({ sessionId: 'S4', workingDirectory: home, command: 'opencode', resume: resume('claude', 'uuid-3') })).rejects.toThrow(/last run on claude/);
      expect(typed).not.toHaveBeenCalled();
    });
  });
});
