import { describe, expect, test } from '@jest/globals';
import { SERVER_INSTRUCTIONS } from '../../../src/mcp/instructions.js';

describe('server instructions', () => {
  test('describe the shim and point agent work to agent-teams in one line', () => {
    expect(SERVER_INSTRUCTIONS).toMatch(/panes/);
    expect(SERVER_INSTRUCTIONS).toMatch(/agent-teams/);
    expect(SERVER_INSTRUCTIONS).toMatch(/team start/);
    expect(SERVER_INSTRUCTIONS.split('\n').filter(line => /agent-teams/.test(line))).toHaveLength(1);
  });

  test('have no task or worker guidance: those tools are gone', () => {
    for (const word of ['task_send', 'task_wait', 'task_reply', 'task.updated', 'worker.attention', 'launch_agents', 'iterm-fanout', 'iterm-project-status', 'orchestrator', 'subagent']) {
      expect(SERVER_INSTRUCTIONS).not.toContain(word);
    }
  });

  test('stay short: they are paid every turn', () => {
    expect(Buffer.byteLength(SERVER_INSTRUCTIONS)).toBeLessThanOrEqual(400);
  });
});
