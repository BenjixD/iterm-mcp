import { afterEach, describe, expect, test } from '@jest/globals';
import { RARE_TOOLS, listTools } from '../../../src/mcp/toolSchemas.js';

// The tools/list payload is sent to every client on every turn. 1.x paid 14,519 bytes
// (27 tools); 2.0 is a shim, about 4,400 (11 tools) and, with ITERM_MCP_ALL_TOOLS, about 4,900.
// If you add a tool or a parameter, keep its text short; raise a budget only if the addition earns it.
const BUDGET_BYTES = 4_500;
const BUDGET_ALL_BYTES = 5_000;
const MAX_DESCRIPTION_CHARS = 300;

const saved = process.env.ITERM_MCP_ALL_TOOLS;
afterEach(() => {
  if (saved === undefined) delete process.env.ITERM_MCP_ALL_TOOLS;
  else process.env.ITERM_MCP_ALL_TOOLS = saved;
});

const names = async () => (await listTools()).tools.map(t => t.name);

describe('tools/list payload', () => {
  test('stays within its byte budget', async () => {
    delete process.env.ITERM_MCP_ALL_TOOLS;
    const { tools } = await listTools();
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test('stays within its byte budget with every tool listed', async () => {
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const { tools } = await listTools();
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThanOrEqual(BUDGET_ALL_BYTES);
  });

  test('no tool description runs long', async () => {
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const { tools } = await listTools();
    const long = tools.filter(t => (t.description ?? '').length > MAX_DESCRIPTION_CHARS).map(t => t.name);
    expect(long).toEqual([]);
  });

  test('tool names are unique and every schema is an object schema', async () => {
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const { tools } = await listTools();
    expect(new Set(tools.map(t => t.name)).size).toBe(tools.length);
    for (const t of tools) expect(t.inputSchema.type).toBe('object');
  });

  test('rarely used tools are listed only with ITERM_MCP_ALL_TOOLS', async () => {
    delete process.env.ITERM_MCP_ALL_TOOLS;
    const base = await names();
    for (const n of RARE_TOOLS) expect(base).not.toContain(n);
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const all = await names();
    for (const n of RARE_TOOLS) expect(all).toContain(n);
  });

  test('the pane tools agent-teams and the iterm-spawn skill rely on stay in the default list', async () => {
    delete process.env.ITERM_MCP_ALL_TOOLS;
    const base = await names();
    for (const n of ['create_session', 'create_window', 'close_window', 'close_sessions', 'list_sessions', 'write_to_terminal', 'read_terminal_output', 'send_to_sessions', 'send_keys', 'wait_for_sessions']) {
      expect(base).toContain(n);
    }
  });

  test('the orchestration tools moved to agent-teams are not listed, even with every tool listed', async () => {
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const all = await names();
    expect(all.filter(n => /^(task_|a2a_|launch_|relaunch_|set_agent_|.*_project$|.*_project_|add_remote_agent|watch_project)/.test(n))).toEqual([]);
  });
});
