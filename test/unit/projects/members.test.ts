import { describe, expect, test } from '@jest/globals';
import { findMemberByLabel, findMemberBySessionId, membersOf, workersOf } from '../../../src/projects/members.js';
import type { Project } from '../../../src/projects/types.js';

const project: Project = {
  id: 'team', name: 'Team', createdAt: '2026-01-01T00:00:00.000Z', orchestratorSessionId: 'ORCH', orchestratorAgentSessionId: 'ses_orch',
  sessions: [
    { sessionId: 'W1', label: 'api', kind: 'agent', addedAt: '' },
    { sessionId: 'S1', label: 'logs', kind: 'shell', addedAt: '' },
    { sessionId: 'remote:bot', label: 'bot', kind: 'remote', addedAt: '' },
  ],
};

describe('members', () => {
  test('the orchestrator is the first member, built from the project', () => {
    const [orchestrator, ...rest] = membersOf(project);
    expect(orchestrator).toMatchObject({ label: 'orchestrator', sessionId: 'ORCH', kind: 'agent', agentSessionId: 'ses_orch' });
    expect(rest.map(m => m.label)).toEqual(['api', 'logs', 'bot']);
  });

  test('found by label or pane, orchestrator included', () => {
    expect(findMemberByLabel(project, 'orchestrator')?.sessionId).toBe('ORCH');
    expect(findMemberByLabel(project, 'logs')?.sessionId).toBe('S1');
    expect(findMemberBySessionId(project, 'ORCH')?.label).toBe('orchestrator');
    expect(findMemberBySessionId(project, 'W1')?.label).toBe('api');
    expect(findMemberByLabel(project, 'nobody')).toBeUndefined();
  });

  test('a project without an orchestrator pane still has the orchestrator, with no pane', () => {
    const bare = { ...project, orchestratorSessionId: undefined };
    expect(findMemberByLabel(bare, 'orchestrator')?.sessionId).toBe('');
    expect(findMemberBySessionId(bare, 'ORCH')).toBeUndefined();
  });

  test('workers are the registered agents', () => {
    expect(workersOf(project).map(m => m.label)).toEqual(['api']);
  });
});
