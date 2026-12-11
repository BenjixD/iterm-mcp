import { describe, expect, test } from '@jest/globals';
import { SERVER_INSTRUCTIONS } from '../../../src/mcp/instructions.js';

describe('server instructions', () => {
  test('mention the task tools', () => {
    expect(SERVER_INSTRUCTIONS).toContain('task_send');
    expect(SERVER_INSTRUCTIONS).toContain('task_wait');
    expect(SERVER_INSTRUCTIONS).toContain('task.updated');
    expect(SERVER_INSTRUCTIONS).toContain('worker.attention');
    expect(SERVER_INSTRUCTIONS).toMatch(/never typed into/);
    expect(SERVER_INSTRUCTIONS).not.toContain('STATUS');
  });

  test('start with the delegation rule, which applies outside a project too', () => {
    const rule = SERVER_INSTRUCTIONS.split('\n\n')[0];
    expect(rule).toMatch(/orchestrator, in or out of a project/);
    expect(rule).toMatch(/launched worker/);
    expect(rule).toMatch(/subagent/);
    expect(rule).toMatch(/git or gh/);
    expect(rule).toMatch(/paid for again on every turn/);
    expect(rule).toMatch(/explicitly asked/);
  });

  test('stay short: they are paid every turn', () => {
    expect(Buffer.byteLength(SERVER_INSTRUCTIONS)).toBeLessThanOrEqual(1_600);
  });
});
