import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHierarchy } from '../../../src/projects/charterView.js';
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
    expect(text).toContain('your pane closes and the worktree is removed');
    expect(text).toContain("External: posting to slack, atlassian, GitHub comments is the communicator's job, and needs the user's yes each time (`external: ask`).");
  });

  test('the Team table has Model and State columns and lists members that have not started', () => {
    const text = team(create().id);
    expect(text).toContain('| Member | Role | Model | State | Skills | Works in | Session |');
    expect(text).toContain('| coder-1 | Implements one work package in its own worktree, tests it, pushes its branch, opens a PR | — | planned | — | — | — |');
    expect(text).toContain('| reviewer-2 | Reviews coders\' PRs against the task and the rules | openai/gpt-5.6-sol | planned |');
  });

  test('a launched member shows its worktree, branch and state', () => {
    const project = create();
    store.addMember(project.id, { sessionId: 'W-1', label: 'coder-1', kind: 'agent', role: 'Codes', model: 'claude-sonnet-5-5', workingDirectory: '/wt/coder-1', worktree: { path: '/wt/coder-1', branch: 'feat/coder-1', repo: '/repo' } });
    store.updateCharter(project.id, c => { c.members[0].state = 'active'; });
    const text = team(project.id);
    expect(text).toMatch(/\| coder-1 \|[^\n]*\| claude-sonnet-5-5 \| active \|[^\n]*\| \/wt\/coder-1 \(branch feat\/coder-1\) \| W-1 \|/);
    expect(text).not.toContain('| coder-1 | Implements one work package in its own worktree, tests it, pushes its branch, opens a PR | — | planned');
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
    expect(text).toContain('Your pane stays open until the orchestrator closes it.');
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
