import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import AgentLauncher from '../../../src/agents/AgentLauncher.js';
import {
  buildAgentCard, buildContextMessage, packageVersion, parseSkills, writeTeamArtifacts,
} from '../../../src/projects/agentCard.js';
import { findMemberByLabel, membersOf } from '../../../src/projects/members.js';
import { ORCHESTRATOR_LABEL } from '../../../src/shared/ids.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';
import { JSONRPC_BINDING, memberInterfaceUrl } from '../../../src/protocol/types.js';
import { TEAM_EXTENSION_URI } from '../../../src/protocol/itermMeta.js';

process.env.ITERM_MCP_AGENT_COMMAND = 'claude';

const ORCHESTRATOR_ROLE = 'Plans the work, assigns tasks, answers questions and coordinates the team';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Parsed JSON: the shape is what the test checks. */
type Json = Record<string, any>;

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-card-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const nonEmpty = (v: unknown) => typeof v === 'string' && v.length > 0;

/** Every `kind` key anywhere in the value. */
function kindFields(value: unknown, path = '$'): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [...(k === 'kind' ? [`${path}.kind`] : []), ...kindFields(v, `${path}.${k}`)]);
}

/** A2A v1.0 AgentCard: required fields, non-empty required arrays. */
function expectValidCard(card: Json) {
  for (const key of ['name', 'description', 'version']) expect(nonEmpty(card[key])).toBe(true);
  for (const key of ['supportedInterfaces', 'defaultInputModes', 'defaultOutputModes', 'skills']) {
    expect(Array.isArray(card[key])).toBe(true);
    expect(card[key].length).toBeGreaterThan(0);
  }
  for (const i of card.supportedInterfaces) {
    for (const key of ['url', 'protocolBinding', 'protocolVersion']) expect(nonEmpty(i[key])).toBe(true);
  }
  for (const s of card.skills) {
    for (const key of ['id', 'name', 'description']) expect(nonEmpty(s[key])).toBe(true);
    expect(Array.isArray(s.tags)).toBe(true);
    expect(s.tags.length).toBeGreaterThan(0);
    expect(s.tags.every(nonEmpty)).toBe(true);
  }
  expect(typeof card.capabilities).toBe('object');
  expect(kindFields(card)).toEqual([]);
}

/** A2A v1.0 Message: required fields and exactly one content field per Part. */
function expectValidMessage(message: Json) {
  expect(message.messageId).toMatch(UUID);
  expect(['ROLE_USER', 'ROLE_AGENT']).toContain(message.role);
  expect(Array.isArray(message.parts)).toBe(true);
  expect(message.parts.length).toBeGreaterThan(0);
  for (const part of message.parts) {
    const content = ['text', 'raw', 'url', 'data'].filter(k => part[k] !== undefined);
    expect(content).toHaveLength(1);
  }
  expect(kindFields(message)).toEqual([]);
}

function makeProject() {
  const project = store.create({
    name: 'Billing v2', description: 'New billing', designDoc: '/d/billing.md',
    context: 'Use the v2 invoice schema.', orchestratorSessionId: 'ORCH-PANE',
  });
  store.addMember(project.id, { sessionId: 'PANE-1', label: 'api', kind: 'agent', role: 'Owns the invoice API', workingDirectory: '/Users/me/repos/api' });
  store.addMember(project.id, { sessionId: 'PANE-2', label: 'logs', kind: 'shell', workingDirectory: '/Users/me/logs' });
  return store.get(project.id)!;
}

describe('buildAgentCard', () => {
  test('the orchestrator card', () => {
    const project = makeProject();
    const card = buildAgentCard(project, findMemberByLabel(project, ORCHESTRATOR_LABEL)!);
    expectValidCard(card);
    expect(card).toMatchObject({
      name: 'orchestrator',
      description: ORCHESTRATOR_ROLE,
      version: packageVersion(),
      supportedInterfaces: [{ url: memberInterfaceUrl('billing-v2', 'orchestrator'), protocolBinding: JSONRPC_BINDING, protocolVersion: '1.0' }],
      capabilities: {
        streaming: false, pushNotifications: false, extendedAgentCard: false,
        extensions: [{ uri: TEAM_EXTENSION_URI, required: false, params: { projectId: 'billing-v2', member: 'orchestrator' } }],
      },
      defaultInputModes: ['text/plain', 'application/json'],
      defaultOutputModes: ['text/plain', 'application/json'],
      skills: [{ id: 'orchestrator', name: 'orchestrator', description: ORCHESTRATOR_ROLE, tags: ['billing-v2', 'orchestrator'] }],
    });
    expect(nonEmpty(card.capabilities.extensions![0].description)).toBe(true);
  });

  test('a worker without skills gets one made from its label and role', () => {
    const project = makeProject();
    const card = buildAgentCard(project, project.sessions[0]);
    expectValidCard(card);
    expect(card.name).toBe('api');
    expect(card.description).toBe('Owns the invoice API');
    expect(card.capabilities.extensions![0].params).toEqual({ projectId: 'billing-v2', member: 'worker' });
    expect(card.skills).toEqual([{ id: 'api', name: 'api', description: 'Owns the invoice API', tags: ['billing-v2', 'worker'] }]);
  });

  test('a member with no role still has a valid card', () => {
    const project = makeProject();
    expectValidCard(buildAgentCard(project, project.sessions[1]));
  });

  test('skills given at launch: id from the name, tags default to [projectId, "worker"]', () => {
    const project = makeProject();
    const member = {
      ...project.sessions[0],
      skills: [
        { name: 'Invoice API design', description: 'Designs endpoints' },
        { id: 'tests', name: 'Test writing', description: 'Writes tests', tags: ['qa'], examples: ['Cover the retry path'] },
        { name: 'Empty tags', description: 'x', tags: [] },
        { name: 'Invoice API design', description: 'Same name again' },
      ],
    };
    const card = buildAgentCard(project, member);
    expectValidCard(card);
    expect(card.skills).toEqual([
      { id: 'invoice-api-design', name: 'Invoice API design', description: 'Designs endpoints', tags: ['billing-v2', 'worker'] },
      { id: 'tests', name: 'Test writing', description: 'Writes tests', tags: ['qa'], examples: ['Cover the retry path'] },
      { id: 'empty-tags', name: 'Empty tags', description: 'x', tags: ['billing-v2', 'worker'] },
      { id: 'invoice-api-design-2', name: 'Invoice API design', description: 'Same name again', tags: ['billing-v2', 'worker'] },
    ]);
  });

  test('an empty skills list means the default skill', () => {
    const project = makeProject();
    const card = buildAgentCard(project, { ...project.sessions[0], skills: [] });
    expect(card.skills.map((s: Json) => s.id)).toEqual(['api']);
  });

  test('version is the package.json version', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    expect(packageVersion()).toBe(pkg.version);
    expect(buildAgentCard(makeProject(), findMemberByLabel(makeProject(), ORCHESTRATOR_LABEL)!).version).toBe(pkg.version);
  });

  test('has no pane ids, paths or other local data', () => {
    const project = makeProject();
    for (const member of membersOf(project)) {
      const json = JSON.stringify(buildAgentCard(project, member));
      expect(json).not.toMatch(/PANE-|ORCH-PANE|sessionId|workingDirectory|briefPath|\/Users\/|\/d\/billing/);
    }
  });
});

describe('buildContextMessage', () => {
  test('text part, then a data part with the project and its members', () => {
    const project = makeProject();
    const message = buildContextMessage(project);
    expectValidMessage(message);
    expect(message).toMatchObject({ contextId: project.contextId, role: 'ROLE_USER', extensions: [TEAM_EXTENSION_URI] });
    expect(message.parts).toEqual([
      { text: 'Use the v2 invoice schema.', mediaType: 'text/markdown' },
      {
        data: {
          project: { id: 'billing-v2', name: 'Billing v2', description: 'New billing', designDoc: '/d/billing.md' },
          members: [
            { label: 'orchestrator', role: ORCHESTRATOR_ROLE, card: 'agents/orchestrator/agent-card.json' },
            { label: 'api', role: 'Owns the invoice API', card: 'agents/api/agent-card.json' },
            { label: 'logs', role: 'Shell pane', card: 'agents/logs/agent-card.json' },
          ],
        },
        mediaType: 'application/json',
      },
    ]);
  });

  test('without context the data part is the only part', () => {
    const project = store.create({ name: 'Bare' });
    const message = buildContextMessage(project);
    expectValidMessage(message);
    expect(message.parts).toHaveLength(1);
    expect(message.parts[0].mediaType).toBe('application/json');
    expect((message.parts[0] as { data: Json }).data.project).toEqual({ id: 'bare', name: 'Bare' });
  });

  test('each message has its own messageId', () => {
    const project = makeProject();
    expect(buildContextMessage(project).messageId).not.toBe(buildContextMessage(project).messageId);
  });

  test('has no pane ids or local paths besides the design doc', () => {
    const json = JSON.stringify(buildContextMessage(makeProject()));
    expect(json).not.toMatch(/PANE-|ORCH-PANE|sessionId|workingDirectory|\/Users\//);
  });
});

describe('cards and context.json on disk', () => {
  const dir = (project: { id: string }) => join(home, 'projects', project.id);
  const readJson = (...parts: string[]): Json => JSON.parse(readFileSync(join(...parts), 'utf8'));

  test('written with the team file for every member, orchestrator included', () => {
    const project = makeProject();
    const base = dir(project);
    expect(readdirSync(join(base, 'agents')).sort()).toEqual(['api', 'logs', 'orchestrator']);
    for (const label of ['orchestrator', 'api', 'logs']) {
      const card = readJson(base, 'agents', label, 'agent-card.json');
      expectValidCard(card);
      expect(card.name).toBe(label);
      expect(card.supportedInterfaces.map((i: Json) => i.protocolBinding)).toEqual(['JSONRPC']);
      expect(JSON.stringify(card)).not.toContain('mcp-tasks');
    }
    const context = readJson(base, 'context.json');
    expectValidMessage(context);
    expect(context.contextId).toBe(project.contextId);
    expect(context.parts[1].data.members.map((m: Json) => m.label)).toEqual(['orchestrator', 'api', 'logs']);
    for (const m of context.parts[1].data.members as Json[]) expect(existsSync(join(base, m.card))).toBe(true);
  });

  test('written for a project with no members yet', () => {
    const project = store.create({ name: 'Empty' });
    expectValidCard(readJson(dir(project), 'agents', 'orchestrator', 'agent-card.json'));
    expectValidMessage(readJson(dir(project), 'context.json'));
  });

  test('skills and role changes reach the card', () => {
    const project = makeProject();
    store.addMember(project.id, { sessionId: 'PANE-1', label: 'api', role: 'Owns billing', skills: [{ name: 'Billing', description: 'Billing rules' }] });
    const card = readJson(dir(project), 'agents', 'api', 'agent-card.json');
    expect(card.description).toBe('Owns billing');
    expect(card.skills.map((s: Json) => s.id)).toEqual(['billing']);
  });

  test('a removed member loses its card folder; the others stay', () => {
    const project = makeProject();
    store.removeMember(project.id, 'PANE-1');
    expect(existsSync(join(dir(project), 'agents', 'api'))).toBe(false);
    expect(existsSync(join(dir(project), 'agents', 'logs', 'agent-card.json'))).toBe(true);
    expect(existsSync(join(dir(project), 'agents', 'orchestrator', 'agent-card.json'))).toBe(true);
    expect(readJson(dir(project), 'context.json').parts.at(-1).data.members.map((m: Json) => m.label)).toEqual(['orchestrator', 'logs']);
  });

  test('a session moved to another project takes its card with it', () => {
    const project = makeProject();
    const other = store.create({ name: 'Other' });
    store.addMember(other.id, { sessionId: 'PANE-1', label: 'api', kind: 'agent' });
    expect(existsSync(join(dir(project), 'agents', 'api'))).toBe(false);
    expect(existsSync(join(dir(other), 'agents', 'api', 'agent-card.json'))).toBe(true);
  });

  test('a folder without a card in agents/ is left alone', () => {
    const project = makeProject();
    mkdirSync(join(dir(project), 'agents', 'scratch'));
    store.setContext(project.id, 'again');
    expect(existsSync(join(dir(project), 'agents', 'scratch'))).toBe(true);
  });

  test('labels that are not safe path segments stay inside agents/', () => {
    const project = makeProject();
    store.addMember(project.id, { sessionId: 'PANE-3', label: '../evil/x', kind: 'agent' });
    store.addMember(project.id, { sessionId: 'PANE-4', label: '..', kind: 'agent' });
    expect(readdirSync(join(dir(project), 'agents')).sort()).toEqual(['%2E%2E', '..%2Fevil%2Fx', 'api', 'logs', 'orchestrator']);
    expect(existsSync(join(dir(project), 'evil'))).toBe(false);
    const context = readJson(dir(project), 'context.json');
    for (const m of context.parts.at(-1).data.members) expect(existsSync(join(dir(project), m.card))).toBe(true);
  });

  test('context.json keeps its messageId until the content changes', () => {
    const project = makeProject();
    const first = readJson(dir(project), 'context.json');
    store.addMember(project.id, { sessionId: 'PANE-1', label: 'api', workingDirectory: '/elsewhere' });
    expect(readJson(dir(project), 'context.json').messageId).toBe(first.messageId);
    store.setContext(project.id, 'New context.');
    const second = readJson(dir(project), 'context.json');
    expect(second.messageId).toMatch(UUID);
    expect(second.messageId).not.toBe(first.messageId);
    expect(second.parts[0].text).toBe('New context.');
    store.setContext(project.id, '');
    expect(readJson(dir(project), 'context.json').parts).toHaveLength(1);
  });

  test('writes leave no temporary files', () => {
    const project = makeProject();
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(d, e.name)) : [e.name]);
    expect(files(dir(project)).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  test('writeTeamArtifacts alone writes the same files', () => {
    const project = makeProject();
    const other = join(home, 'elsewhere');
    writeTeamArtifacts(other, project);
    expect(readJson(other, 'agents', 'api', 'agent-card.json')).toEqual(readJson(dir(project), 'agents', 'api', 'agent-card.json'));
  });
});

describe('parseSkills', () => {
  test('keeps given fields, trims, and drops empty tags and examples', () => {
    expect(parseSkills([{ name: ' Review ', description: ' Reviews code ', tags: [], examples: ['  ', 'Review PR 3'] }, { id: ' r2 ', name: 'B', description: 'd', tags: ['x', ''] }]))
      .toEqual([{ name: 'Review', description: 'Reviews code', examples: ['Review PR 3'] }, { id: 'r2', name: 'B', description: 'd', tags: ['x'] }]);
  });

  test('undefined stays undefined; bad input is an error', () => {
    expect(parseSkills(undefined)).toBeUndefined();
    expect(parseSkills([])).toEqual([]);
    expect(() => parseSkills('review')).toThrow(/skills must be an array/);
    expect(() => parseSkills([{ description: 'x' }])).toThrow(/skills\[0\]\.name is required/);
    expect(() => parseSkills([{ name: 'x', description: ' ' }])).toThrow(/skills\[0\]\.description is required/);
  });
});

describe('skills at launch', () => {
  const runner = () => jest.fn<RunAppleScript>().mockResolvedValue('');
  const fast = { timeoutMs: 30, pollMs: 5, stableMs: 0 };
  const skills = [{ name: 'API design', description: 'Designs the API' }];

  test('launch_agent saves skills on the member and in its card', async () => {
    const project = store.create({ name: 'Team' });
    const result = await new AgentLauncher(store, runner(), fast).launch({
      sessionId: 'W-1', workingDirectory: home, label: 'api', role: 'Owns the API', projectId: project.id, skills,
    });
    expect(result.member!.skills).toEqual(skills);
    expect(store.get('team')!.sessions[0].skills).toEqual(skills);
    const card = JSON.parse(readFileSync(join(home, 'projects', 'team', 'agents', 'api', 'agent-card.json'), 'utf8'));
    expect(card.skills).toEqual([{ id: 'api-design', name: 'API design', description: 'Designs the API', tags: ['team', 'worker'] }]);
  });

  test('launchMany takes skills per agent', async () => {
    const project = store.create({ name: 'Team' });
    const results = await new AgentLauncher(store, runner(), fast).launchMany([
      { sessionId: 'W-1', workingDirectory: home, label: 'a', projectId: project.id, skills },
      { sessionId: 'W-2', workingDirectory: home, label: 'b', projectId: project.id },
    ]);
    expect(results.map(r => r.ok)).toEqual([true, true]);
    const [a, b] = store.get('team')!.sessions;
    expect(a.skills).toEqual(skills);
    expect(b.skills).toBeUndefined();
  });

  test('relaunch_agent keeps the skills, or replaces them', async () => {
    const project = store.create({ name: 'Team' });
    const launcher = new AgentLauncher(store, runner(), fast, { agentRunning: async () => false });
    await launcher.launch({ sessionId: 'W-1', workingDirectory: home, label: 'api', projectId: project.id, skills });
    await launcher.relaunch({ sessionId: 'W-1' });
    expect(store.get('team')!.sessions[0].skills).toEqual(skills);
    const newer = [{ name: 'Reviews', description: 'Reviews PRs', tags: ['review'] }];
    await launcher.relaunch({ sessionId: 'W-1', skills: newer });
    expect(store.get('team')!.sessions[0].skills).toEqual(newer);
  });
});
