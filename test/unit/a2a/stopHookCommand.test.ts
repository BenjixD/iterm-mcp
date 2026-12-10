import { describe, expect, test } from '@jest/globals';
import { isAbsolute, basename } from 'node:path';
import { stopHookCommand } from '../../../src/a2a/stopHookCommand.js';
import { hiddenRemindersEnabled } from '../../../src/shared/reminders.js';

describe('stopHookCommand', () => {
  test('is node, the absolute path of stopHook.js, then home, project and label', () => {
    const { command, args } = stopHookCommand('/h', 'team', 'api');
    expect(command).toBe(process.execPath);
    expect(isAbsolute(args[0])).toBe(true);
    expect(basename(args[0])).toBe('stopHook.js');
    expect(args.slice(1)).toEqual(['/h', 'team', 'api']);
  });
});

describe('hiddenRemindersEnabled', () => {
  test('is on unless ITERM_MCP_HIDDEN_REMINDERS is 0', () => {
    expect(hiddenRemindersEnabled({})).toBe(true);
    expect(hiddenRemindersEnabled({ ITERM_MCP_HIDDEN_REMINDERS: '1' })).toBe(true);
    expect(hiddenRemindersEnabled({ ITERM_MCP_HIDDEN_REMINDERS: '0' })).toBe(false);
  });
});
