import { describe, expect, test } from '@jest/globals';
import { toolError } from '../../../src/mcp/ToolError.js';

describe('toolError', () => {
  test('cuts a failed osascript down to the line that says what went wrong', () => {
    const script = 'on lookupDetail(errs)\n  return errs\nend lookupDetail\n' + 'x'.repeat(1500);
    const error = new Error(`Command failed: osascript -e '${script}'\n${script.length}:${script.length}: execution error: iTerm session not found: ABC-1 (1)\n`);
    expect((toolError(error) as Error).message).toBe('iTerm session not found: ABC-1');
  });

  test('passes any other error through untouched', () => {
    const error = new Error('Unknown project: nope. Use list_projects to see existing projects.');
    expect(toolError(error)).toBe(error);
  });
});
