import { describe, expect, test } from '@jest/globals';
import { listTools } from '../../src/toolSchemas.js';

// The tools/list payload is sent to every client on every turn. Baseline was
// 38,771 bytes; it is now about 26,450. If you add a tool or a parameter,
// keep its text short; raise the budget only if the addition earns it.
const BUDGET_BYTES = 27_500;
const MAX_DESCRIPTION_CHARS = 1_000;

describe('tools/list payload', () => {
  test('stays within its byte budget', async () => {
    const { tools } = await listTools();
    const bytes = Buffer.byteLength(JSON.stringify(tools));
    expect(bytes).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test('no tool description runs long', async () => {
    const { tools } = await listTools();
    const long = tools.filter(t => (t.description ?? '').length > MAX_DESCRIPTION_CHARS).map(t => t.name);
    expect(long).toEqual([]);
  });

  test('tool names are unique and every schema is an object schema', async () => {
    const { tools } = await listTools();
    expect(new Set(tools.map(t => t.name)).size).toBe(tools.length);
    for (const t of tools) expect(t.inputSchema.type).toBe('object');
  });

  test('close_session is folded into close_sessions in the list (the handler still takes it)', async () => {
    const { tools } = await listTools();
    expect(tools.map(t => t.name)).not.toContain('close_session');
    expect(tools.map(t => t.name)).toContain('close_sessions');
  });
});
