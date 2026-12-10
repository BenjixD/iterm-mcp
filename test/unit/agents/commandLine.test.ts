import { describe, expect, test } from '@jest/globals';
import { buildCommandLine, shellQuote, stopHookSettings } from '../../../src/agents/commandLine.js';

const build = (workingDirectory: string, command: string, extraArgs?: string, briefPath?: string, paneTitle?: string, addDir?: string) =>
  buildCommandLine({ workingDirectory, command, extraArgs, briefPath, paneTitle, addDir, env: {} });

describe('buildCommandLine', () => {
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
    expect(buildCommandLine({ workingDirectory: '/r', command: 'opencode', briefPath: '/b.md', paneTitle: 'N', agentSessionId: 'ses_abc', env: {} }))
      .toBe(`cd '/r' && opencode --session 'ses_abc' --prompt "$(cat '/b.md')"`);
    expect(buildCommandLine({ workingDirectory: '/r', command: 'claude', agentSessionId: 'ses_abc', env: {} }))
      .toBe(`cd '/r' && claude`);
  });
});

describe('buildCommandLine stop hook', () => {
  const stopHook = { command: '/usr/bin/node', args: ['/b/a2a/stopHook.js', "/h o'me", 'team', 'api'] };

  test('claude gets a Stop hook in --settings, quoted for the shell', () => {
    const line = buildCommandLine({ workingDirectory: '/r', command: 'claude', stopHook, env: {} });
    expect(line).toBe(`cd '/r' && claude --settings ${shellQuote(stopHookSettings(stopHook))}`);
    expect(JSON.parse(stopHookSettings(stopHook))).toEqual({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/bin/node', args: stopHook.args, timeout: 5 }] }] },
    });
  });

  test('not for other commands, and not when extraArgs has its own --settings', () => {
    expect(buildCommandLine({ workingDirectory: '/r', command: 'opencode', stopHook, env: {} })).toBe(`cd '/r' && opencode`);
    expect(buildCommandLine({ workingDirectory: '/r', command: 'claude', extraArgs: '--settings /s.json', stopHook, env: {} })).toBe(`cd '/r' && claude --settings /s.json`);
    expect(buildCommandLine({ workingDirectory: '/r', command: 'claude', extraArgs: '--setting-sources user', stopHook, env: {} })).toContain(`--settings '{`);
  });

  test('comes before extraArgs and the brief', () => {
    const line = buildCommandLine({ workingDirectory: '/r', command: 'claude', extraArgs: '--permission-mode plan', briefPath: '/b.md', stopHook, env: {} });
    expect(line).toMatch(/claude --settings '.*' --permission-mode plan -- "\$\(cat '\/b\.md'\)"$/);
  });
});

test('shellQuote escapes single quotes', () => {
  expect(shellQuote("it's")).toBe(`'it'\\''s'`);
});

describe('buildCommandLine environment', () => {
  test('launched agents inherit the registry and trace settings', () => {
    const line = buildCommandLine({ workingDirectory: '/repo', command: 'claude', env: { ITERM_MCP_HOME: "/h o'me", ITERM_MCP_TRACE: '/t.jsonl', OTHER: 'x' } });
    expect(line).toBe(`cd '/repo' && ITERM_MCP_HOME='/h o'\\''me' ITERM_MCP_TRACE='/t.jsonl' claude`);
  });
});
