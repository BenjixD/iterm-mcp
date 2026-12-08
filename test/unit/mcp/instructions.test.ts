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
});
