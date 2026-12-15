import { afterEach, describe, expect, test } from '@jest/globals';
import { handlers, runTool } from '../../../src/mcp/handlers/index.js';
import { listTools } from '../../../src/mcp/toolSchemas.js';
import { toolError } from '../../../src/mcp/handlers/shared.js';

const saved = process.env.ITERM_MCP_ALL_TOOLS;
afterEach(() => {
  if (saved === undefined) delete process.env.ITERM_MCP_ALL_TOOLS;
  else process.env.ITERM_MCP_ALL_TOOLS = saved;
});

describe('tool dispatch', () => {
  test('every listed tool has a handler, and every handler is listed', async () => {
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const listed = (await listTools()).tools.map(t => t.name);
    expect(listed.filter(n => !handlers.has(n))).toEqual([]);
    expect([...handlers.keys()].filter(n => !listed.includes(n))).toEqual([]);
  });

  test('the tools that moved to agent-teams are gone', async () => {
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const listed = (await listTools()).tools.map(t => t.name);
    const removed = ['launch_agents', 'launch_agent', 'relaunch_agent', 'set_agent_model', 'watch_project', 'add_remote_agent', 'create_project', 'close_session',
      'task_send', 'task_wait', 'a2a_issue_token'];
    expect(listed.filter(n => removed.includes(n))).toEqual([]);
    for (const name of removed) await expect(runTool(name, {})).rejects.toThrow('Unknown tool');
  });

  test('an unknown name, even one on Object.prototype, is an unknown tool', async () => {
    await expect(runTool('no_such_tool', {})).rejects.toThrow('Unknown tool');
    await expect(runTool('constructor', {})).rejects.toThrow('Unknown tool');
    await expect(runTool('__proto__', {})).rejects.toThrow('Unknown tool');
  });

  test('a handler gets its arguments and throws its own validation errors', async () => {
    await expect(runTool('send_keys', {})).rejects.toThrow('sessionId is required');
  });
});

describe('toolError', () => {
  test('cuts a failed osascript down to the line that says what went wrong', () => {
    const script = 'on lookupDetail(errs)\n  return errs\nend lookupDetail\n' + 'x'.repeat(1500);
    const error = new Error(`Command failed: osascript -e '${script}'\n${script.length}:${script.length}: execution error: iTerm session not found: ABC-1 (1)\n`);
    expect((toolError(error) as Error).message).toBe('iTerm session not found: ABC-1');
  });

  test('passes any other error through untouched', () => {
    const error = new Error('something else');
    expect(toolError(error)).toBe(error);
  });
});
