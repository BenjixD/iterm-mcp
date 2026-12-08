import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/ProjectStore.js';
import TaskStore from '../../../src/TaskStore.js';
import EventLog from '../../../src/EventLog.js';
import WorkerMonitor from '../../../src/WorkerMonitor.js';
import { buildAgentCards, cardIsStale, refreshCard } from '../../../src/AgentCard.js';
import { buildTraceEntry } from '../../../src/Trace.js';
import { TEAM_EXTENSION_URI, type AgentCard } from '../../../src/A2ATypes.js';
import { startFakeRemote } from './fakeRemoteAgent.js';

let home: string;
let projects: ProjectStore;
let store: TaskStore;
let agent: Awaited<ReturnType<typeof startFakeRemote>> | undefined;

const card = (over: Partial<AgentCard> = {}): AgentCard => ({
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
const addRemote = (label = 'helper', extra: Record<string, unknown> = {}) =>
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
  rmSync(home, { recursive: true, force: true });
});

describe('remote members in the project', () => {
  test('are stored with sessionId remote:<label> and RemoteMember data', () => {
    const member = addRemote('helper', { role: 'Researcher', credentialRef: 'team/helper', fetchedAt: '2026-12-05T10:00:00.000Z' });
    expect(member).toMatchObject({
      sessionId: 'remote:helper', label: 'helper', kind: 'remote', role: 'Researcher',
      remote: { cardUrl: 'http://remote.example/helper/.well-known/agent-card.json', credentialRef: 'team/helper', cardFetchedAt: '2026-12-05T10:00:00.000Z' },
    });
    expect(new ProjectStore(home).get('team')!.sessions.map(s => s.kind)).toEqual(['agent', 'remote']);
  });

  test('the same remote:<label> can be in two projects (no pane eviction)', () => {
    projects.create({ name: 'Other' });
    addRemote();
    projects.addRemoteMember('other', { label: 'helper', cardUrl: 'http://remote.example/c', card: card() });
    expect(projects.get('team')!.sessions.some(s => s.label === 'helper')).toBe(true);
    expect(projects.get('other')!.sessions.some(s => s.label === 'helper')).toBe(true);
  });

  test('labels must be free: an agent label, "orchestrator" and an empty label are refused', () => {
    expect(() => addRemote('api')).toThrow(/already a member/);
    expect(() => addRemote('orchestrator')).toThrow(/reserved/);
    expect(() => addRemote(' ')).toThrow(/label is required/);
  });

  test('the member card is the fetched card, stored as its agent-card.json', () => {
    addRemote();
    expect(JSON.parse(readFileSync(cardFile(), 'utf8'))).toEqual(card());
    const cards = buildAgentCards(projects.get('team')!, join(home, 'projects', 'team'));
    expect(cards.map(c => c.label)).toEqual(['orchestrator', 'api', 'helper']);
    expect(cards[2].card).toEqual(card());
    // Without the folder the card is derived like any member's.
    expect(buildAgentCards(projects.get('team')!)[2].card.description).toBe('Remote A2A agent');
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
    const cards = buildAgentCards(projects.get('team')!, join(home, 'projects', 'team'));
    expect(cards.find(c => c.label === 'caller')!.card.description).toBe('Calls us');
    expect(projects.get('team')!.sessions.find(s => s.label === 'caller')!.kind).toBe('remote');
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
    const members = context.parts.find((p: { data?: unknown }) => p.data).data.members;
    expect(members.map((m: { label: string }) => m.label)).toEqual(['orchestrator', 'api', 'helper']);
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
    expect((await refreshCard(projects, 'team', 'helper', { now: () => at + 3600e3 }))!.description).toBe('old');
    expect(agent.requests.filter(r => r.kind === 'card')).toHaveLength(0);

    const fresh = await refreshCard(projects, 'team', 'helper', { now: () => at + 25 * 3600e3 });
    expect(fresh!.description).toBe('Looks things up');
    expect(JSON.parse(readFileSync(cardFile(), 'utf8')).description).toBe('Looks things up');
    expect(teamFile()).toContain('Looks things up');

    await agent.close();
    agent = undefined;
    const kept = await refreshCard(projects, 'team', 'helper', { now: () => at + 60 * 3600e3 });
    expect(kept!.description).toBe('Looks things up');
  });

  test('a remote without a card URL is an error', async () => {
    projects.addSession('team', { sessionId: 'remote:caller', label: 'caller', kind: 'remote' });
    await expect(refreshCard(projects, 'team', 'caller')).rejects.toThrow(/card URL/);
  });
});

describe('the monitor skips remote members', () => {
  test('never reads, nudges or flags a remote member or its tasks', async () => {
    addRemote();
    const t = store.create('team', { from: 'orchestrator', to: 'helper', message: 'work', idPrefix: 'R', remote: { label: 'helper', taskId: 'rt-1', cardUrl: 'http://x' } });
    const log = new EventLog(home);
    const read: string[] = [];
    const sent: string[] = [];
    let now = 0;
    const m = new WorkerMonitor({
      store: projects, log, tasks: store, now: () => now,
      livePanes: async () => new Set(['W1', 'remote:helper']),
      readScreens: async ids => { read.push(...ids); return new Map(ids.map(id => [id, { contents: '  …/repo  ctrl+p commands' }])); },
      send: async (id: string, _text: string) => { sent.push(id); return true; },
    }, { taskIdleMs: 1000, stallMs: 1000 });
    for (const at of [0, 5000, 10_000, 20_000]) { now = at; await m.poll(); await m.poll(); }
    expect(read).toContain('W1');
    expect(read).not.toContain('remote:helper');
    expect(sent).not.toContain('remote:helper');
    expect((store.get('team', t.id)!.metadata![TEAM_EXTENSION_URI] as { stalled?: boolean }).stalled).toBeUndefined();
    expect(log.entries('team').filter(e => e.name === 'worker.attention' && e.data.label === 'helper')).toEqual([]);
  });
});

describe('the trace', () => {
  test('never holds a credential passed as an argument', () => {
    const entry = buildTraceEntry('add_remote_agent', { label: 'helper', credential: 's3cret' }, 0, undefined, undefined, 1, 'P');
    expect(JSON.stringify(entry)).not.toContain('s3cret');
    expect((entry.args as { label: string }).label).toBe('helper');
    expect(buildTraceEntry('x', { a: 1 }, 0, undefined, undefined, 1, 'P').args).toEqual({ a: 1 });
  });
});
