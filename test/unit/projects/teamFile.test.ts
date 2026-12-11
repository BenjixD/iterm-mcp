import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import { renderTeamFile } from '../../../src/projects/teamFile.js';
import AgentLauncher from '../../../src/agents/AgentLauncher.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';

const FAST = { timeoutMs: 30, pollMs: 5, stableMs: 0 };

// The launcher otherwise follows whichever agent is running the tests.
process.env.ITERM_MCP_AGENT_COMMAND = 'claude';

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-test-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('team file', () => {
  test('is written on create and kept in step with the team', async () => {
    const project = store.create({
      name: 'Billing v2', description: 'New billing', designDoc: '/d/billing.md',
      context: 'Use the v2 invoice schema.', orchestratorSessionId: 'ORCH-1',
    });
    const file = store.teamFilePath(project.id);
    expect(file).toBe(join(home, 'projects', 'billing-v2', 'TEAM.md'));
    let team = readFileSync(file, 'utf8');
    expect(team).toContain('# Billing v2 — team');
    expect(team).toContain('Use the v2 invoice schema.');
    expect(team).toContain('| orchestrator | Plans the work');
    expect(team).toContain('ORCH-1');
    expect(team).toContain('`[from orchestrator]`');
    expect(team).toContain('No marker: the user typed it directly');

    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    await new AgentLauncher(store, runner, FAST).launch({
      sessionId: 'W-1', workingDirectory: home, label: 'api', role: 'Owns the | invoice API', projectId: project.id,
    });
    store.setContext(project.id, 'Updated context.');
    team = readFileSync(file, 'utf8');
    expect(team).toContain('| api | Owns the \\| invoice API |');
    expect(team).toContain('Updated context.');
    expect(team).not.toContain('Use the v2 invoice schema.');

    store.removeMember(project.id, 'W-1');
    expect(readFileSync(file, 'utf8')).not.toContain('| api |');
  });

  test('briefs can point at the team file and the role', async () => {
    const project = store.create({ name: 'P' });
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const result = await new AgentLauncher(store, runner, FAST).launch({
      sessionId: 'W-1', workingDirectory: home, label: 'api', role: 'Owns the API', projectId: project.id,
      brief: 'You are {{label}} ({{role}}). Read {{teamFile}} first.',
    });
    expect(readFileSync(result.briefPath!, 'utf8')).toBe(`You are api (Owns the API). Read ${store.teamFilePath(project.id)} first.\n`);
  });
});

describe('team file in A2A form', () => {
  const dirOf = (id: string) => join(home, 'projects', id);

  test('the roster has a Skills column with skill names', () => {
    const project = store.create({ name: 'Billing', orchestratorSessionId: 'ORCH-1' });
    store.addMember(project.id, { sessionId: 'W-1', label: 'api', kind: 'agent', role: 'Owns the API', workingDirectory: '/r/api',
      skills: [{ name: 'API design', description: 'd' }, { name: 'Tests', description: 'd' }] });
    store.addMember(project.id, { sessionId: 'W-2', label: 'docs', kind: 'agent', role: 'Writes docs', workingDirectory: '/r/docs' });
    const team = readFileSync(store.teamFilePath(project.id), 'utf8');
    expect(team).toContain('| Member | Role | Skills | Works in | Session |\n| --- | --- | --- | --- | --- |');
    expect(team).toContain('| orchestrator | Plans the work, assigns tasks, answers questions and coordinates the team | orchestrator | — | ORCH-1 |');
    expect(team).toContain('| api | Owns the API | API design, Tests | /r/api | W-1 |');
    expect(team).toContain('| docs | Writes docs | docs | /r/docs | W-2 |');
  });

  test('an A2A section points at context.json and the cards as the machine-readable form', () => {
    const project = store.create({ name: 'Billing' });
    const team = readFileSync(store.teamFilePath(project.id), 'utf8');
    const section = team.slice(team.indexOf('## A2A'), team.indexOf('## Who is talking to you'));
    expect(section).toContain(join(dirOf(project.id), 'context.json'));
    expect(section).toContain(join(dirOf(project.id), 'agents') + '/<label>/agent-card.json');
    expect(section).toMatch(/machine-readable form/);
  });

  test('the context section is the context message text', () => {
    const project = store.create({ name: 'Billing', context: '  Use the v2 schema.  ' });
    const team = readFileSync(store.teamFilePath(project.id), 'utf8');
    expect(team).toContain('## Context\n\nUse the v2 schema.\n\n## Team');
    store.setContext(project.id, '');
    expect(readFileSync(store.teamFilePath(project.id), 'utf8')).toContain('_The orchestrator has not written any shared context yet._');
  });

  const fixture = (name: string) => readFileSync(new URL(`../../fixtures/${name}.md`, import.meta.url), 'utf8');
  const rules = (text: string) => text.slice(text.indexOf('## Who is talking to you'));
  const withOrch = { id: 'p', name: 'P', createdAt: '', sessions: [], orchestratorSessionId: 'ORCH-1' } as any;
  const noOrch = { id: 'p', name: 'P', createdAt: '', sessions: [] } as any;

  test('the rules are word for word the fixtures, with and without an orchestrator', () => {
    expect(rules(renderTeamFile(withOrch, '/t/TEAM.md'))).toBe(fixture('team-rules'));
    expect(rules(renderTeamFile(noOrch, '/t/TEAM.md'))).toBe(fixture('team-rules-no-orchestrator'));
  });

  test('the file on disk has the same rules', () => {
    const project = store.create({ name: 'P', orchestratorSessionId: 'ORCH-1' });
    expect(rules(readFileSync(store.teamFilePath(project.id), 'utf8'))).toBe(fixture('team-rules'));
  });

  test('cards go with their member', () => {
    const project = store.create({ name: 'P' });
    store.addMember(project.id, { sessionId: 'W-1', label: 'api', kind: 'agent' });
    expect(existsSync(join(dirOf('p'), 'agents', 'api', 'agent-card.json'))).toBe(true);
    store.removeMember(project.id, 'W-1');
    expect(existsSync(join(dirOf('p'), 'agents', 'api'))).toBe(false);
    expect(readFileSync(store.teamFilePath('p'), 'utf8')).not.toContain('| api |');
  });
});

describe('team file task rules', () => {
  const base = { id: 'p', name: 'P', sessions: [], createdAt: '', updatedAt: '' } as any;
  const withOrch = { ...base, orchestratorSessionId: 'ORCH-1' };

  test('has the task rules and nothing of the screen protocol', () => {
    const text = renderTeamFile(withOrch, '/t/TEAM.md');
    expect(text).toContain('## Tasks');
    expect(text).toContain('task_get');
    expect(text).toContain('task_update(state: "working")');
    expect(text).toContain('state: "input-required"');
    expect(text).toContain('state: "completed"');
    expect(text).toContain('`"rejected"`');
    expect(text).toContain('`task_send`');
    expect(text).toContain('A message without `T-n` or the `[iterm-mcp]` marker is chat or the user');
    expect(text).toContain('`send_to_sessions` is only for shell panes and free-form chat, never for work');
    expect(text).toContain('Remote A2A agents can appear in the roster');
    expect(text).not.toContain('## Making requests to the orchestrator');
    expect(text).not.toContain('REQUEST:');
    expect(text).not.toContain('STATUS');
    expect(text).not.toContain('ORCH-1`');
  });

  test('says a pointer or a message with a task id is about a task', () => {
    const text = renderTeamFile(withOrch, '/t/TEAM.md');
    const talking = text.slice(text.indexOf('## Who is talking to you'), text.indexOf('## Tasks'));
    expect(talking).toContain('carries a task id (`T-n`)');
    expect(talking).toContain('is about a task');
  });

  test('without an orchestrator, requests go to a peer as tasks or into the task_update message', () => {
    const text = renderTeamFile(base, '/t/TEAM.md');
    expect(text).toContain('no orchestrator session');
    expect(text).toContain('Anything else goes in your `task_update` message');
    expect(text).not.toContain('STATUS');
  });
});

describe('team file safety rules', () => {
  test('tells members never to print credential files', () => {
    const text = renderTeamFile({ id: 'p', name: 'P', createdAt: '', sessions: [] }, '/t/TEAM.md');
    expect(text).toMatch(/Never print secrets/);
    expect(text).toMatch(/\.yarnrc\.yml/);
  });
});

describe('team file wording', () => {
  const withOrch = { id: 'p', name: 'P', createdAt: '', sessions: [], orchestratorSessionId: 'ORCH-1' } as any;
  const rules = (text: string) => text.slice(text.indexOf('## Who is talking to you'));

  test('without a charter, tells a worker to take what it needs to the orchestrator unless the context says who talks to whom', () => {
    const text = rules(renderTeamFile(withOrch, '/t/TEAM.md'));
    expect(text).toContain('If you need something from another member, tell the orchestrator, unless the project context says who talks to whom.');
    expect(text).not.toContain("You don't hand work to other agents");
    expect(text).not.toContain('At a shared interface');
    expect(text).not.toContain('Talks to');
  });

  test('with a charter, tells a worker to do its task and points at the Talks to column', () => {
    const project = { ...withOrch, charter: { template: 't', approval: 'everywhere', retire: 'close', external: 'ask', externalTools: [], externalRead: [], members: [] } };
    expect(rules(renderTeamFile(project, '/t/TEAM.md'))).toContain("You do your task. You don't hand work to other agents; if you need something from another member, tell the orchestrator.");
    expect(rules(renderTeamFile(project, '/t/TEAM.md'))).toContain('The roster\'s "Talks to" column is who you may `task_send` directly');
  });
});
