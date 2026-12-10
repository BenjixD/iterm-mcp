import { afterEach, describe, expect, test } from '@jest/globals';
import { RARE_TOOLS, listTools } from '../../../src/mcp/toolSchemas.js';

// The tools/list payload is sent to every client on every turn. Baseline was
// 38,771 bytes; the default list is now about 23,050 and the full list (with
// ITERM_MCP_ALL_TOOLS) about 27,200. If you add a tool or a parameter, keep its
// text short; raise a budget only if the addition earns it.
const BUDGET_BYTES = 23_800;
const BUDGET_ALL_BYTES = 28_000;
const MAX_DESCRIPTION_CHARS = 1_000;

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

  test('close_session and launch_agent are folded into close_sessions and launch_agents (handlers still take them)', async () => {
    process.env.ITERM_MCP_ALL_TOOLS = '1';
    const all = await names();
    expect(all).not.toContain('close_session');
    expect(all).not.toContain('launch_agent');
    expect(all).toContain('close_sessions');
    expect(all).toContain('launch_agents');
  });

  test('the tools skills rely on stay in the default list', async () => {
    delete process.env.ITERM_MCP_ALL_TOOLS;
    const base = await names();
    for (const n of ['create_session', 'launch_agents', 'wait_for_sessions', 'task_send', 'task_wait', 'task_update', 'set_agent_model', 'send_keys', 'relaunch_agent']) {
      expect(base).toContain(n);
    }
  });
});
