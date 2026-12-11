import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeLinks, linksOf, renderHierarchy } from '../../../src/projects/charterView.js';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import { renderTeamFile } from '../../../src/projects/teamFile.js';
import { parseTemplate } from '../../../src/teams/format.js';
import { buildCharter } from '../../../src/teams/index.js';

const fullTeam = () => parseTemplate(readFileSync(fileURLToPath(new URL('../../../templates/full-team.md', import.meta.url)), 'utf8')).template!;

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-charterview-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('renderHierarchy', () => {
  test('draws the user\'s example: groups collapsed, checkers shown as "checked by"', () => {
    expect(renderHierarchy(buildCharter(fullTeam()))).toBe([
      'user',
      '└─ orchestrator',
      '   ├─ coder-1..3  (checked by reviewer-1..2)',
      '   ├─ researcher  (checked by research-adversary)',
      '   ├─ communicator',
      '   └─ watcher',
    ].join('\n'));
  });
});

describe('TEAM.md of a project with a charter', () => {
  const create = () => store.create({ name: 'Big change', orchestratorSessionId: 'ORCH', charter: buildCharter(fullTeam(), undefined, '2026-12-11T14:02:00.000Z') });
  const team = (id: string) => readFileSync(store.teamFilePath(id), 'utf8');

  test('has a Charter section between Context and Team', () => {
    const text = team(create().id);
    const order = ['## Context', '## Charter', '## Team', '## A2A'].map(h => text.indexOf(h));
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain('Template: full-team · Approval: orchestrator-only · Approved: 2026-12-11 14:02 UTC');
    expect(text).toContain('Rules: coders own disjoint files');
    expect(text).toContain('Authority: the orchestrator changes the team and tells the user. The watcher only proposes');
    expect(text).toContain('has its pane closed and its worktree removed once the task is completed');
    expect(text).toContain('the "When done" column of the Team table');
    expect(text).toContain("External: posting to slack, atlassian, GitHub comments is the communicator's job, and needs the user's yes each time (`external: ask`).");
  });

  test('the Team table has Model, State and Talks to columns and lists members that have not started', () => {
    const text = team(create().id);
    expect(text).toContain('| Member | Role | Model | State | When done | Talks to | Skills | Works in | Session |');
    expect(text).toContain('| coder-1 | Implements one work package in its own worktree, tests it, pushes its branch, opens a PR | — | planned | closes when done | orchestrator, reviewer-1..2 | — | — | — |');
    expect(text).toContain('| reviewer-2 | Reviews coders\' PRs against the task and the rules | openai/gpt-5.6-sol | planned | stays on call | orchestrator, coder-1..3 | — | — | — |');
    expect(text).toMatch(/\| watcher \|[^\n]*\| stays on call \| orchestrator \|/);
  });

  test('a launched member shows its worktree, branch and state', () => {
    const project = create();
    store.addMember(project.id, { sessionId: 'W-1', label: 'coder-1', kind: 'agent', role: 'Codes', model: 'claude-sonnet-5-5', workingDirectory: '/wt/coder-1', worktree: { path: '/wt/coder-1', branch: 'feat/coder-1', repo: '/repo' } });
    store.updateCharter(project.id, c => { c.members[0].state = 'active'; });
    const text = team(project.id);
    expect(text).toMatch(/\| coder-1 \|[^\n]*\| claude-sonnet-5-5 \| active \|[^\n]*\| \/wt\/coder-1 \(branch feat\/coder-1\) \| W-1 \|/);
    expect(text).not.toContain('| coder-1 | Implements one work package in its own worktree, tests it, pushes its branch, opens a PR | — | planned');
  });

  test('a launched member shows its resolved value: its own key, else its kind, else the team\'s', () => {
    const template = parseTemplate(`---\nformat: 1\nname: t\napproval: everywhere\n---\n## coder\nrole: Codes\n\n## scout\nrole: Looks\nkind: research\nretire: keep\n\n## helper\nrole: Helps\n`).template!;
    const project = store.create({ name: 'Resolved', charter: buildCharter(template) });
    store.addMember(project.id, { sessionId: 'W-1', label: 'coder', kind: 'agent', role: 'Codes' });
    store.addMember(project.id, { sessionId: 'W-2', label: 'helper', kind: 'agent', role: 'Helps', roleKind: 'communicator' });
    const text = team(project.id);
    expect(text).toMatch(/\| coder \|[^\n]*\| planned \| closes when done \|[^\n]*\| W-1 \|/);
    expect(text).toMatch(/\| helper \|[^\n]*\| planned \| stays on call \|[^\n]*\| W-2 \|/);
    expect(text).toMatch(/\| scout \|[^\n]*\| planned \| stays on call \|/);
  });

  test('the orchestrator and remote members have no When done', () => {
    const project = store.create({ name: 'Mixed', orchestratorSessionId: 'ORCH', charter: buildCharter(fullTeam()) });
    store.addMember(project.id, { sessionId: 'remote:partner', label: 'partner', kind: 'remote', role: 'Elsewhere' });
    const text = team(project.id);
    expect(text).toMatch(/\| [^\n]*\| active \| — \|[^\n]*\| ORCH \|/);
    expect(text).toMatch(/\| partner \|[^\n]*\| — \|[^\n]*\| remote \|/);
  });

  test('the code-change rule says to push and open a PR', () => {
    const text = team(create().id);
    expect(text).toContain('Push your branch and open a PR before you report done');
    expect(text).not.toContain("don't push or open a PR unless the user asks");
  });

  test('without a charter the file is as before', () => {
    const plain = store.create({ name: 'Plain' });
    const text = renderTeamFile(store.get(plain.id)!, store.teamFilePath(plain.id));
    expect(text).not.toContain('## Charter');
    expect(text).toContain('| Member | Role | Skills | Works in | Session |');
    expect(text).toContain("don't push or open a PR unless the user asks");
  });

  test('retire: keep and external: auto change the wording', () => {
    const template = { ...fullTeam(), retire: 'keep' as const, external: 'auto' as const };
    const project = store.create({ name: 'Keep', charter: buildCharter(template) });
    const text = team(project.id);
    expect(text).toContain('This team keeps everyone (`retire: keep`).');
    expect(text).toContain('| coder-1 | Implements one work package in its own worktree, tests it, pushes its branch, opens a PR | — | planned | stays on call |');
    expect(text).toContain('needs no extra yes from the user (`external: auto`)');
  });
});

describe('destinations in the charter section', () => {
  const render = (destinations?: Parameters<typeof buildCharter>[0]['destinations']) => {
    const project = store.create({ name: 'D', orchestratorSessionId: 'ORCH', charter: buildCharter({ ...fullTeam(), destinations: destinations ?? {} }) });
    return renderTeamFile(store.get(project.id)!, store.teamFilePath(project.id));
  };

  test('none approved: the communicator only drafts', () => {
    expect(render()).toContain('- none approved: the communicator only drafts, nothing is posted.');
  });

  test('approved ones are listed per service', () => {
    const text = render({ slack: { channels: ['#eng'], dm: false }, jira: { epic: 'ABC-12' } });
    expect(text).toContain('- Slack: channels #eng; dm no');
    expect(text).toContain('- Jira: epic ABC-12');
    expect(text).not.toContain('none approved');
  });
});

describe('linksOf', () => {
  const template = (members: string) => parseTemplate(`---\nformat: 1\nname: t\napproval: everywhere\n---\n${members}`).template!;
  const charter = buildCharter(template([
    '## coder x2\nrole: Codes\n',
    '## designer\nrole: Designs\ntalks-to: coder\n',
    '## reviewer\nrole: Reviews\nchecks: coder-1\n',
    '## scribe\nrole: Writes\n',
  ].join('\n')));

  test('a reviewer and what it checks, in both directions', () => {
    expect(linksOf(charter, 'reviewer')).toEqual(['coder-1']);
    expect(linksOf(charter, 'coder-1')).toEqual(['designer', 'reviewer']);
    expect(linksOf(charter, 'coder-2')).toEqual(['designer']);
  });

  test('a talks-to pair is symmetric, whichever side declared it, and a group id covers its members', () => {
    expect(linksOf(charter, 'designer')).toEqual(['coder-1', 'coder-2']);
    expect(linksOf(charter, 'coder-2')).toContain('designer');
  });

  test('a member with no links has only the orchestrator, and an unknown label has none', () => {
    expect(linksOf(charter, 'scribe')).toEqual([]);
    expect(describeLinks(charter, 'scribe')).toBe('orchestrator');
    expect(linksOf(charter, 'ghost')).toEqual([]);
    expect(describeLinks(charter, 'coder-1')).toBe('orchestrator, designer, reviewer');
  });

  test('a charter saved before talks-to existed has no talksTo and still works', () => {
    const old = buildCharter(template('## a\nrole: A\n\n## b\nrole: B\nchecks: a\n'));
    old.members.forEach(m => { delete m.talksTo; });
    expect(linksOf(old, 'a')).toEqual(['b']);
  });
});
