import { describe, expect, test } from '@jest/globals';
import { toLaunchOptions } from '../../../src/mcp/handlers/args.js';

describe('toLaunchOptions roleKind', () => {
  test('is parsed, or left out', () => {
    expect(toLaunchOptions({ workingDirectory: '/r', roleKind: 'Reviewer' }).roleKind).toBe('reviewer');
    expect(toLaunchOptions({ workingDirectory: '/r' }).roleKind).toBeUndefined();
  });

  test('an unknown kind is an error that lists the kinds', () => {
    expect(() => toLaunchOptions({ workingDirectory: '/r', roleKind: 'boss' })).toThrow(/roleKind must be one of/);
  });
});
