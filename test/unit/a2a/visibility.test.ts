import { describe, expect, test } from '@jest/globals';
import { TEAM_EXTENSION_URI } from '../../../src/A2ATypes.js';
import { remoteCanSee, stripMessage, stripStreamResponse, stripTask } from '../../../src/a2a/visibility.js';
import { servedCard } from '../../../src/a2a/servedCard.js';
import { buildAgentCard } from '../../../src/AgentCard.js';
import type { Message, Task } from '../../../src/A2ATypes.js';
import type { Project } from '../../../src/ProjectStore.js';

const message = (from: string, extra: Partial<Message> = {}): Message => ({ messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }], extensions: ['x'], metadata: { [TEAM_EXTENSION_URI]: { from, secret: 1 }, other: 1 }, ...extra });
/** The iterm-mcp metadata of a task or message. */
const meta = (x: Task | Message | undefined) => x!.metadata![TEAM_EXTENSION_URI] as Record<string, unknown>;
const task = (): Task => ({
  id: 'T-1',
  contextId: 'c',
  status: { state: 'TASK_STATE_WORKING', timestamp: 't', message: message('api') },
  history: [message('guest'), message('api')],
  artifacts: [{ artifactId: 'a', parts: [{ text: 'v' }], metadata: { [TEAM_EXTENSION_URI]: { toSessionId: 'P' } } }],
  metadata: {
    [TEAM_EXTENSION_URI]: { projectId: 'team', from: 'guest', to: 'api', toSessionId: 'P', createdAt: 't', stalled: true, stallNudged: true, remote: { label: 'x', taskId: 'r', cardUrl: 'u' } },
    custom: 'kept',
  },
});

describe('stripping', () => {
  test('keeps only from and to under the team extension, and other keys', () => {
    const out = stripTask(task());
    expect(out.metadata).toEqual({ [TEAM_EXTENSION_URI]: { from: 'guest', to: 'api' }, custom: 'kept' });
    expect(out.status.message!.metadata).toEqual({ [TEAM_EXTENSION_URI]: { from: 'api' }, other: 1 });
    expect(meta(out.history![0])).toEqual({ from: 'guest' });
    expect(out.artifacts![0].metadata).toBeUndefined();
    expect(out).toMatchObject({ id: 'T-1', contextId: 'c', status: { state: 'TASK_STATE_WORKING', timestamp: 't' } });
  });

  test('does not change the original', () => {
    const t = task();
    stripTask(t);
    expect(meta(t).toSessionId).toBe('P');
    expect(meta(t.history![0]).secret).toBe(1);
  });

  test('a task or message with no metadata stays without', () => {
    expect(stripMessage({ messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'x' }] }).metadata).toBeUndefined();
    expect(stripTask({ id: 'T', status: { state: 'TASK_STATE_WORKING' } })).toEqual({ id: 'T', status: { state: 'TASK_STATE_WORKING' } });
  });

  test('historyLength keeps the last N', () => {
    expect(stripTask(task(), 1).history).toHaveLength(1);
    expect(stripTask(task(), 0).history).toEqual([]);
    expect(stripTask(task(), 5).history).toHaveLength(2);
  });

  test('stream events are stripped', () => {
    const e = stripStreamResponse({ statusUpdate: { taskId: 'T-1', contextId: 'c', status: { state: 'TASK_STATE_WORKING', message: message('api') } } });
    expect(e.statusUpdate!.status.message!.metadata).toEqual({ [TEAM_EXTENSION_URI]: { from: 'api' }, other: 1 });
    const a = stripStreamResponse({ artifactUpdate: { taskId: 'T-1', contextId: 'c', artifact: task().artifacts![0] } });
    expect(a.artifactUpdate!.artifact.metadata).toBeUndefined();
    expect(meta(stripStreamResponse({ task: task() }).task)).toEqual({ from: 'guest', to: 'api' });
  });

  test('only the sender and the assignee see a task', () => {
    expect(remoteCanSee('guest', task())).toBe(true);
    expect(remoteCanSee('api', task())).toBe(true);
    expect(remoteCanSee('other', task())).toBe(false);
    expect(remoteCanSee('orchestrator', task())).toBe(false);
  });
});

describe('the served card', () => {
  const project: Project = { id: 'team', name: 'Team', createdAt: 't', sessions: [{ sessionId: 'A', label: 'api', kind: 'agent', addedAt: 't' }] };

  test('lists only the JSON-RPC interface, at the daemon address', () => {
    const stored = buildAgentCard(project, project.sessions[0]);
    const served = servedCard(stored, 4242, 'team', 'api');
    expect(served.supportedInterfaces).toEqual([{ url: 'http://127.0.0.1:4242/p/team/agents/api/', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
    expect(stored.supportedInterfaces.map(i => i.protocolBinding)).toEqual(['JSONRPC']);
    expect(stored.capabilities.streaming).toBe(false);
    expect(served.capabilities.streaming).toBe(true);
    expect(served.skills).toEqual(stored.skills);
  });

  test('replaces an old JSON-RPC interface instead of listing it twice', () => {
    const stored = servedCard(buildAgentCard(project, project.sessions[0]), 1111, 'team', 'api');
    const served = servedCard(stored, 2222, 'team', 'api');
    expect(served.supportedInterfaces.filter(i => i.protocolBinding === 'JSONRPC')).toHaveLength(1);
    expect(served.supportedInterfaces[0].url).toContain(':2222/');
  });

  test('encodes labels in the URL', () => {
    const served = servedCard(buildAgentCard(project, project.sessions[0]), 1, 'team', 'a b');
    expect(served.supportedInterfaces[0].url).toBe('http://127.0.0.1:1/p/team/agents/a%20b/');
  });
});
