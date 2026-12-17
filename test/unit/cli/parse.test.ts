import { describe, expect, test } from '@jest/globals';
import { isCliInvocation, parseCommand, UsageError } from '../../../src/cli/parse.js';

describe('isCliInvocation', () => {
  test('no arguments start the MCP server, as MCP clients start it', () => {
    expect(isCliInvocation([])).toBe(false);
  });

  test('anything but a CLI word is left to the server, as before', () => {
    expect(isCliInvocation(['--stdio'])).toBe(false);
    expect(isCliInvocation(['serve'])).toBe(false);
    expect(isCliInvocation(['/some/config.json'])).toBe(false);
  });

  test('pane, window and help words are the CLI', () => {
    for (const word of ['pane', 'window', 'help', '--help', '-h']) expect(isCliInvocation([word])).toBe(true);
  });
});

describe('parseCommand: pane open', () => {
  test('title, group, layout and the command after --', () => {
    expect(parseCommand(['pane', 'open', '--title', 'coder-1', '--group', 'proj', '--layout', 'bottom', '--', 'opencode', '--session', 'ses_1'])).toEqual({
      kind: 'pane-open', json: false, title: 'coder-1', group: 'proj', layout: 'bottom', command: 'opencode --session ses_1',
    });
  });

  test('every word of the command is quoted, so it reaches the program as given', () => {
    const command = parseCommand(['pane', 'open', '--', 'opencode', '--prompt', "it's a $HOME; test", '--json']);
    expect(command).toMatchObject({ command: `opencode --prompt 'it'\\''s a $HOME; test' --json` });
    expect((command as { json: boolean }).json).toBe(false);
  });

  test('options may come after the subcommand in any order, and --opt=value works', () => {
    expect(parseCommand(['pane', 'open', '--json', '--group=p', '--near', 'ABC-1', '--cwd', '/tmp', '--profile', 'Dev'])).toEqual({
      kind: 'pane-open', json: true, group: 'p', near: 'ABC-1', cwd: '/tmp', profile: 'Dev', title: undefined, layout: undefined,
    });
  });

  test('--spawn is for pane open only', () => {
    expect(parseCommand(['pane', 'open', '--title', 'orchestrator', '--spawn'])).toMatchObject({ kind: 'pane-open', title: 'orchestrator', spawn: true });
    expect(parseCommand(['pane', 'open', '--title', 'coder-1'])).not.toHaveProperty('spawn');
    expect(() => parseCommand(['pane', 'list', '--spawn'])).toThrow(/does not take --spawn/);
  });

  test('a pane with no command is allowed', () => {
    expect(parseCommand(['pane', 'open', '--group', 'p'])).toMatchObject({ kind: 'pane-open', group: 'p' });
    expect(parseCommand(['pane', 'open', '--group', 'p', '--'])).not.toHaveProperty('command');
  });

  test.each([
    [['pane', 'open', '--layout', 'auto'], '--layout must be side, bottom or window'],
    [['pane', 'open', 'opencode'], 'the command goes after --'],
    [['pane', 'open', '--group', ' '], '--group must not be empty'],
    [['pane', 'open', '--group'], 'argument missing'],
    [['pane', 'open', '--bogus'], 'Unknown option'],
    [['pane', 'open', '--window', '3'], 'pane open does not take --window'],
  ])('rejects %j', (argv, message) => {
    expect(() => parseCommand(argv)).toThrow(UsageError);
    expect(() => parseCommand(argv)).toThrow(message);
  });
});

describe('parseCommand: the other commands', () => {
  test('pane close takes one session id', () => {
    expect(parseCommand(['pane', 'close', 'ABC-123'])).toEqual({ kind: 'pane-close', json: false, sessionId: 'ABC-123' });
    expect(() => parseCommand(['pane', 'close'])).toThrow('pane close takes one sessionId');
    expect(() => parseCommand(['pane', 'close', 'A', 'B'])).toThrow(UsageError);
  });

  test('pane focus takes one session id', () => {
    expect(parseCommand(['pane', 'focus', 'ABC-123'])).toEqual({ kind: 'pane-focus', json: false, sessionId: 'ABC-123' });
    expect(parseCommand(['pane', 'focus', 'ABC-123', '--json'])).toEqual({ kind: 'pane-focus', json: true, sessionId: 'ABC-123' });
    expect(() => parseCommand(['pane', 'focus'])).toThrow('pane focus takes one sessionId');
    expect(() => parseCommand(['pane', 'focus', 'A', 'B'])).toThrow(UsageError);
    expect(() => parseCommand(['pane', 'focus', 'A', '--group', 'g'])).toThrow('pane focus does not take --group');
  });

  test('pane list, with and without a group', () => {
    expect(parseCommand(['pane', 'list', '--group', 'proj', '--json'])).toEqual({ kind: 'pane-list', json: true, group: 'proj' });
    expect(parseCommand(['pane', 'list'])).toEqual({ kind: 'pane-list', json: false, group: undefined });
  });

  test('window close takes a group or a window, not both and not neither', () => {
    expect(parseCommand(['window', 'close', '--group', 'proj'])).toEqual({ kind: 'window-close', json: false, group: 'proj', windowId: undefined });
    expect(parseCommand(['window', 'close', '--window', '42'])).toEqual({ kind: 'window-close', json: false, group: undefined, windowId: '42' });
    expect(() => parseCommand(['window', 'close'])).toThrow('window close takes --group or --window');
    expect(() => parseCommand(['window', 'close', '--group', 'a', '--window', '1'])).toThrow(UsageError);
  });

  test('unknown commands and help', () => {
    expect(() => parseCommand(['pane', 'explode'])).toThrow('Unknown command: pane explode');
    expect(() => parseCommand(['window'])).toThrow('Unknown command');
    expect(parseCommand(['help'])).toEqual({ kind: 'help' });
    expect(parseCommand(['pane', 'open', '--help'])).toEqual({ kind: 'help' });
    expect(parseCommand(['-h'])).toEqual({ kind: 'help' });
  });
});
