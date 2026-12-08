import { afterEach, describe, expect, test } from '@jest/globals';
import { handlers, runTool } from '../../../src/mcp/handlers/index.js';
import { listTools } from '../../../src/mcp/toolSchemas.js';
import { isTaskTool } from '../../../src/mcp/TaskTools.js';
import { isTokenTool } from '../../../src/mcp/tokenTools.js';
import { toolError } from '../../../src/mcp/handlers/shared.js';

// Tools a handler still accepts but tools/list no longer shows.
const UNLISTED = ['close_session', 'launch_agent'];

const saved = process.env.ITERM_MCP_ALL_TOOLS;
afterEach(() => {
  if (saved === undefined) delete process.env.ITERM_MCP_ALL_TOOLS;
  else process.env.ITERM_MCP_ALL_TOOLS = saved;
});

describe('tool dispatch', () => {
  test('every listed tool has a handler (or is a task or token tool), and nothing else is handled', async () => {
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const listed = (await listTools()).tools.map(t => t.name);
    const missing = listed.filter(n => !handlers.has(n) && !isTaskTool(n) && !isTokenTool(n));
    expect(missing).toEqual([]);
    const unlisted = [...handlers.keys()].filter(n => !listed.includes(n));
    expect(unlisted.sort()).toEqual([...UNLISTED].sort());
  });

  test('an unknown name, even one on Object.prototype, is an unknown tool', async () => {
    await expect(runTool('no_such_tool', {})).rejects.toThrow('Unknown tool');
    await expect(runTool('constructor', {})).rejects.toThrow('Unknown tool');
    await expect(runTool('__proto__', {})).rejects.toThrow('Unknown tool');
  });

  test('a handler gets its arguments and throws its own validation errors', async () => {
    await expect(runTool('send_keys', {})).rejects.toThrow('sessionId is required');
    await expect(runTool('close_session', {})).rejects.toThrow('sessionId is required');
    await expect(runTool('set_agent_model', {})).rejects.toThrow('sessionId is required');
  });
});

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
