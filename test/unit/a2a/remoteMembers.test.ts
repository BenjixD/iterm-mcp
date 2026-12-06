// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/ProjectStore.js';
import TaskStore from '../../../src/TaskStore.js';
import EventLog from '../../../src/EventLog.js';
import TaskTools from '../../../src/TaskTools.js';
import WorkerMonitor from '../../../src/WorkerMonitor.js';
import { buildAgentCards, cardIsStale, refreshCard } from '../../../src/AgentCard.js';
import { buildTraceEntry } from '../../../src/Trace.js';
import { ITERM_META } from '../../../src/A2ATypes.js';
import { startFakeRemote } from './fakeRemoteAgent.js';

let home, projects, store, agent;

const card = (over = {}) => ({
  name: 'Remote Researcher',
  description: 'Looks things up',
  supportedInterfaces: [{ url: 'http://127.0.0.1:1/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
  version: '1.0.0',
  capabilities: { streaming: false },
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  skills: [{ id: 'research', name: 'Research', description: 'Finds facts', tags: ['research'] }],
  ...over,
});
const addRemote = (label = 'helper', extra = {}) =>
  projects.addRemoteMember('team', { label, cardUrl: `http://remote.example/${label}/.well-known/agent-card.json`, card: card(), ...extra });
const teamFile = () => readFileSync(projects.teamFilePath('team'), 'utf8');
const cardFile = (label = 'helper') => join(home, 'projects', 'team', 'agents', label, 'agent-card.json');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-rm-'));
  projects = new ProjectStore(home);
  store = new TaskStore(home);
  projects.create({ name: 'Team', orchestratorSessionId: 'ORCH' });
  projects.addSession('team', { sessionId: 'W1', label: 'api', kind: 'agent', workingDirectory: '/repo/api' });
});

afterEach(async () => {
  await agent?.close();
  agent = undefined;
  delete process.env.ITERM_MCP_A2A;
  delete process.env.ITERM_MCP_A2A_HTTP;
  rmSync(home, { recursive: true, force: true });
});

describe('remote members in the project', () => {
  test('are stored with sessionId remote:<label> and RemoteMember data', () => {
    const member = addRemote('helper', { role: 'Researcher', credentialRef: 'team/helper', fetchedAt: '2026-12-05T10:00:00.000Z' });
    expect(member).toMatchObject({
      sessionId: 'remote:helper', label: 'helper', kind: 'remote', role: 'Researcher',
      remote: { cardUrl: 'http://remote.example/helper/.well-known/agent-card.json', credentialRef: 'team/helper', cardFetchedAt: '2026-12-05T10:00:00.000Z' },
    });
    expect(new ProjectStore(home).get('team').sessions.map(s => s.kind)).toEqual(['agent', 'remote']);
  });

  test('the same remote:<label> can be in two projects (no pane eviction)', () => {
    projects.create({ name: 'Other' });
    addRemote();
    projects.addRemoteMember('other', { label: 'helper', cardUrl: 'http://remote.example/c', card: card() });
    expect(projects.get('team').sessions.some(s => s.label === 'helper')).toBe(true);
    expect(projects.get('other').sessions.some(s => s.label === 'helper')).toBe(true);
  });

  test('labels must be free: an agent label, "orchestrator" and an empty label are refused', () => {
    expect(() => addRemote('api')).toThrow(/already a member/);
    expect(() => addRemote('orchestrator')).toThrow(/reserved/);
    expect(() => addRemote(' ')).toThrow(/label is required/);
  });

  test('the member card is the fetched card, stored as its agent-card.json', () => {
    addRemote();
    expect(JSON.parse(readFileSync(cardFile(), 'utf8'))).toEqual(card());
    const cards = buildAgentCards(projects.get('team'), join(home, 'projects', 'team'));
    expect(cards.map(c => c.label)).toEqual(['orchestrator', 'api', 'helper']);
    expect(cards[2].card).toEqual(card());
    // Without the folder the card is derived like any member's.
    expect(buildAgentCards(projects.get('team'))[2].card.description).toBe('Remote A2A agent');
  });

  test('the stored card survives later changes to the project and is removed with the member', () => {
    addRemote();
    projects.setContext('team', 'new context');
    projects.addSession('team', { sessionId: 'W2', label: 'web', kind: 'agent' });
    expect(JSON.parse(readFileSync(cardFile(), 'utf8')).name).toBe('Remote Researcher');
    projects.removeSession('team', 'remote:helper');
    expect(existsSync(cardFile())).toBe(false);
  });

  test('a remote that only sends (no card URL) gets a derived card', () => {
    projects.addSession('team', { sessionId: 'remote:caller', label: 'caller', kind: 'remote', role: 'Calls us' });
    const cards = buildAgentCards(projects.get('team'), join(home, 'projects', 'team'));
    expect(cards.find(c => c.label === 'caller').card.description).toBe('Calls us');
    expect(projects.get('team').sessions.find(s => s.label === 'caller').kind).toBe('remote');
  });
});

describe('TEAM.md', () => {
  test('lists a remote member with "remote" in the Session column and the card URL as where it works', () => {
    addRemote('helper', { role: 'Researcher' });
    const row = teamFile().split('\n').find(l => l.startsWith('| helper |'));
    expect(row).toBe('| helper | Researcher | Research | http://remote.example/helper/.well-known/agent-card.json | remote |');
    const agentRow = teamFile().split('\n').find(l => l.startsWith('| api |'));
    expect(agentRow).toContain('/repo/api');
    expect(agentRow).toContain('W1');
  });

  test('without a role the row shows the remote card description', () => {
    addRemote();
    expect(teamFile()).toContain('| helper | Looks things up | Research |');
  });

  test('the shared context message lists the remote member', () => {
    addRemote();
    const context = JSON.parse(readFileSync(join(home, 'projects', 'team', 'context.json'), 'utf8'));
    const members = context.parts.find(p => p.data).data.members;
    expect(members.map(m => m.label)).toEqual(['orchestrator', 'api', 'helper']);
  });
});

describe('refreshCard', () => {
  test('is stale when never fetched or older than a day', () => {
    const member = addRemote('helper', { fetchedAt: '2026-12-05T10:00:00.000Z' });
    const at = Date.parse('2026-12-05T10:00:00.000Z');
    expect(cardIsStale(member, at + 23 * 3600e3)).toBe(false);
    expect(cardIsStale(member, at + 25 * 3600e3)).toBe(true);
    expect(cardIsStale({ ...member, remote: { cardUrl: 'x' } }, at)).toBe(true);
  });

  test('re-fetches only when stale, keeps the stored card if the fetch fails', async () => {
    agent = await startFakeRemote();
    const at = Date.now();
    projects.addRemoteMember('team', { label: 'helper', cardUrl: agent.cardUrl, card: card({ description: 'old' }), fetchedAt: new Date(at).toISOString() });
    expect((await refreshCard(projects, 'team', 'helper', { now: () => at + 3600e3 })).description).toBe('old');
    expect(agent.requests.filter(r => r.kind === 'card')).toHaveLength(0);

    const fresh = await refreshCard(projects, 'team', 'helper', { now: () => at + 25 * 3600e3 });
    expect(fresh.description).toBe('Looks things up');
    expect(JSON.parse(readFileSync(cardFile(), 'utf8')).description).toBe('Looks things up');
    expect(teamFile()).toContain('Looks things up');

    await agent.close();
    agent = undefined;
    const kept = await refreshCard(projects, 'team', 'helper', { now: () => at + 60 * 3600e3 });
    expect(kept.description).toBe('Looks things up');
  });

  test('a remote without a card URL is an error', async () => {
    projects.addSession('team', { sessionId: 'remote:caller', label: 'caller', kind: 'remote' });
    await expect(refreshCard(projects, 'team', 'caller')).rejects.toThrow(/card URL/);
  });
});

describe('the monitor skips remote members', () => {
  test('never reads, nudges or flags a remote member or its tasks', async () => {
    addRemote();
    process.env.ITERM_MCP_A2A = '1';
    const t = store.create('team', { from: 'orchestrator', to: 'helper', message: 'work', idPrefix: 'R', remote: { label: 'helper', taskId: 'rt-1', cardUrl: 'http://x' } });
    const log = new EventLog(home);
    const read = [];
    const sent = [];
    let now = 0;
    const m = new WorkerMonitor({
      store: projects, log, tasks: store, now: () => now,
      livePanes: async () => new Set(['W1', 'remote:helper']),
      readScreen: async id => { read.push(id); return '  …/repo  ctrl+p commands'; },
      send: async (id, text) => { sent.push(id); return true; },
    }, { taskIdleMs: 1000, stallMs: 1000 });
    for (const at of [0, 5000, 10_000, 20_000]) { now = at; await m.poll(); await m.poll(); }
    expect(read).toContain('W1');
    expect(read).not.toContain('remote:helper');
    expect(sent).not.toContain('remote:helper');
    expect(store.get('team', t.id).metadata[ITERM_META].stalled).toBeUndefined();
    expect(log.entries('team').filter(e => e.name === 'worker.attention' && e.data.label === 'helper')).toEqual([]);
  });
});

describe('task tools and remote members', () => {
  let calls, tools, pane, reply;

  beforeEach(() => {
    addRemote('helper', { role: 'Researcher' });
    process.env.ITERM_MCP_A2A = '1';
    process.env.ITERM_MCP_A2A_HTTP = '1';
    calls = [];
    pane = 'ORCH';
    reply = (path, body) => {
      if (path === '/_admin/remote/send') {
        const task = store.create('team', { from: body.from, to: body.to, message: body.message, idPrefix: 'R', contextId: body.contextId, remote: { label: body.to, taskId: 'rt-1', cardUrl: 'http://x' } });
        return { taskId: task.id, remoteTaskId: 'rt-1' };
      }
      return { ok: true };
    };
    const nudges = [];
    tools = new TaskTools({
      store, projects, events: new EventLog(home), self: () => pane,
      send: async (messages) => { nudges.push(...messages); return messages.map(m => ({ sessionId: m.sessionId, ok: true })); },
      remote: async (path, body) => { calls.push({ path, body }); return reply(path, body); },
    });
    tools.nudges = nudges;
  });

  test('task_send goes through /_admin/remote/send, creates R-1 and never nudges', async () => {
    const result = await tools.call('task_send', { to: 'helper', message: 'Find the capital of France' });
    expect(result).toEqual([{ taskId: 'R-1', to: 'helper', nudged: false }]);
    expect(calls).toEqual([{ path: '/_admin/remote/send', body: { projectId: 'team', from: 'orchestrator', to: 'helper', message: 'Find the capital of France', contextId: projects.get('team').contextId } }]);
    expect(tools.nudges).toEqual([]);
    expect(store.list('team')).toHaveLength(1);
  });

  test('task_send to a pane and a remote member in one call', async () => {
    const result = await tools.call('task_send', { to: ['api', 'helper'], message: 'both' });
    expect(result.map(r => [r.to, r.taskId])).toEqual([['api', 'T-1'], ['helper', 'R-1']]);
    expect(tools.nudges.map(n => n.sessionId)).toEqual(['W1']);
  });

  test('an error from the daemon is that recipient\'s error', async () => {
    reply = () => { throw new Error('VersionNotSupportedError: nope'); };
    const result = await tools.call('task_send', { to: 'helper', message: 'x' });
    expect(result).toEqual([{ to: 'helper', nudged: false, error: 'VersionNotSupportedError: nope' }]);
    expect(store.list('team')).toEqual([]);
  });

  test('refused without ITERM_MCP_A2A_HTTP=1, and for a remote with no card URL', async () => {
    delete process.env.ITERM_MCP_A2A_HTTP;
    expect((await tools.call('task_send', { to: 'helper', message: 'x' }))[0].error).toMatch(/ITERM_MCP_A2A_HTTP=1/);
    process.env.ITERM_MCP_A2A_HTTP = '1';
    projects.addSession('team', { sessionId: 'remote:caller', label: 'caller', kind: 'remote' });
    expect((await tools.call('task_send', { to: 'caller', message: 'x' }))[0].error).toMatch(/without a card URL/);
    expect(calls).toEqual([]);
  });

  test('task_reply and task_cancel on an R-* task go to the daemon and report the stored state', async () => {
    await tools.call('task_send', { to: 'helper', message: 'x' });
    store.update('team', 'R-1', { by: 'helper', state: 'TASK_STATE_INPUT_REQUIRED', message: 'Which?' });
    calls.length = 0;
    reply = (path, body) => { store.update('team', body.taskId, { by: body.from, message: body.message, state: 'TASK_STATE_WORKING' }); return { ok: true }; };
    expect(await tools.call('task_reply', { taskId: 'R-1', message: 'France' })).toEqual({ taskId: 'R-1', state: 'working', nudged: false });
    expect(calls).toEqual([{ path: '/_admin/remote/reply', body: { projectId: 'team', from: 'orchestrator', taskId: 'R-1', message: 'France' } }]);

    calls.length = 0;
    reply = (path, body) => { store.update('team', body.taskId, { by: body.from, state: 'TASK_STATE_CANCELED', message: body.reason }); return { ok: true }; };
    expect(await tools.call('task_cancel', { taskId: 'R-1', reason: 'not needed' })).toEqual({ taskId: 'R-1', state: 'canceled', nudged: false });
    expect(calls).toEqual([{ path: '/_admin/remote/cancel', body: { projectId: 'team', from: 'orchestrator', taskId: 'R-1', reason: 'not needed' } }]);
    expect(tools.nudges).toEqual([]);
  });

  test('the local rules still apply before anything goes out', async () => {
    await tools.call('task_send', { to: 'helper', message: 'x' });
    store.update('team', 'R-1', { by: 'helper', state: 'TASK_STATE_COMPLETED', message: 'done' });
    calls.length = 0;
    await expect(tools.call('task_reply', { taskId: 'R-1', message: 'more' })).rejects.toThrow(/already completed/);
    await expect(tools.call('task_cancel', { taskId: 'R-1' })).rejects.toThrow(/TaskNotCancelableError/);
    pane = 'W1';
    await expect(tools.call('task_cancel', { taskId: 'R-1' })).rejects.toThrow(/Not allowed/);
    expect(calls).toEqual([]);
  });

  test('task_get, task_list and task_wait work on R-* tasks', async () => {
    await tools.call('task_send', { to: 'helper', message: 'Find it' });
    const cursor = (await tools.call('task_wait', { timeoutSeconds: 0 })).cursor;
    store.update('team', 'R-1', { by: 'helper', state: 'TASK_STATE_COMPLETED', message: 'Paris', artifacts: [{ name: 'answer', parts: [{ text: 'Paris' }] }] });
    const waited = await tools.call('task_wait', { cursor, timeoutSeconds: 0 });
    expect(waited.changed).toEqual([expect.objectContaining({ id: 'R-1', to: 'helper', state: 'completed', lastMessage: 'Paris' })]);
    const got = await tools.call('task_get', { taskId: 'R-1' });
    expect(got).toMatchObject({ id: 'R-1', from: 'orchestrator', to: 'helper', state: 'completed' });
    expect(got.history.map(h => [h.from, h.text])).toEqual([['orchestrator', 'Find it'], ['helper', 'Paris']]);
    const listed = await tools.call('task_list', { to: 'helper' });
    expect(listed.tasks.map(t => t.id)).toEqual(['R-1']);
  });

  test('a stalled remote task shows in task_wait attention', async () => {
    await tools.call('task_send', { to: 'helper', message: 'Find it' });
    const cursor = (await tools.call('task_wait', { timeoutSeconds: 0 })).cursor;
    store.update('team', 'R-1', { by: 'system', stalled: true });
    new EventLog(home).append('team', 'worker.attention', { projectId: 'team', label: 'helper', sessionId: 'remote:helper', kind: 'stalled', state: 'remote', reason: 'R-1', confidence: 'confirmed' });
    const waited = await tools.call('task_wait', { cursor, timeoutSeconds: 0 });
    expect(waited.attention).toEqual([{ label: 'helper', kind: 'stalled', reason: 'R-1', tasks: ['R-1'] }]);
  });
});

describe('the trace', () => {
  test('never holds a credential passed as an argument', () => {
    const entry = buildTraceEntry('add_remote_agent', { label: 'helper', credential: 's3cret' }, 0, undefined, undefined, 1, 'P');
    expect(JSON.stringify(entry)).not.toContain('s3cret');
    expect(entry.args.label).toBe('helper');
    expect(buildTraceEntry('x', { a: 1 }, 0, undefined, undefined, 1, 'P').args).toEqual({ a: 1 });
  });
});
