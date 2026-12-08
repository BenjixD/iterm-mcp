import { describe, expect, test } from '@jest/globals';
import { paneRow, projectView } from '../../../src/mcp/replies.js';

const project = {
  id: 'p', name: 'P', description: 'd', context: 'long team context', orchestratorSessionId: 'o', orchestratorAgentSessionId: 'ses_x', contextId: 'c', createdAt: 't',
  sessions: [],
};
const member = { sessionId: 's1', label: 'a', kind: 'agent' as const, workingDirectory: '/w', briefPath: '/b.md', role: 'r', agentSessionId: 'ses_a', skills: [{ name: 'n', description: 'd' }], addedAt: 't' };

describe('projectView', () => {
  test('leaves out the team context, bookkeeping ids, skills and briefs', () => {
    const view = projectView(project, [{ ...member, alive: true }]);
    expect(view).toEqual({
      id: 'p', name: 'P', description: 'd', orchestratorSessionId: 'o', contextId: 'c', createdAt: 't',
      sessions: [{ sessionId: 's1', label: 'a', kind: 'agent', workingDirectory: '/w', role: 'r' }],
    });
  });

  test('marks a closed pane alive: false, and keeps recent output', () => {
    const [s] = projectView(project, [{ ...member, alive: false, recentOutput: 'x', looksScrolled: true }]).sessions;
    expect(s).toMatchObject({ alive: false, recentOutput: 'x', looksScrolled: true });
  });
});

describe('paneRow', () => {
  test('keeps isCurrent only when true', () => {
    expect(paneRow({ sessionId: 'a', isCurrent: false })).toEqual({ sessionId: 'a' });
    expect(paneRow({ sessionId: 'a', isCurrent: true })).toEqual({ sessionId: 'a', isCurrent: true });
  });
});
