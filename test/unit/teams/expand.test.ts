import { describe, expect, test } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project } from '../../../src/projects/index.js';
import { buildCharter, expandMember } from '../../../src/teams/index.js';
import { parseTemplate } from '../../../src/teams/format.js';

const source = `---
format: 1
name: t
description: d
approval: everywhere
---
## coder x2
role: Implements a package
worktree: yes
Own only your files.

## reviewer
role: Reviews
kind: reviewer
model: openai/gpt-5.6-sol
agent: opencode
checks: coder
start: on-demand
`;

const projectOf = (mutate?: (p: Project) => void): Project => {
  const project: Project = { id: 'p', name: 'P', createdAt: 'now', sessions: [], charter: buildCharter(parseTemplate(source).template!) };
  mutate?.(project);
  return project;
};

type Entry = Parameters<typeof expandMember>[0] & { workingDirectory?: string };
const expand = (entry: Entry, project?: Project) => expandMember(entry, project);

describe('expandMember', () => {
  test('fills label, role, kind, model, agent, worktree and approval from the charter member', () => {
    const out = expand({ member: 'reviewer', projectId: 'p', workingDirectory: '/r' }, projectOf());
    expect(out).toMatchObject({ label: 'reviewer', role: 'Reviews', roleKind: 'reviewer', model: 'openai/gpt-5.6-sol', command: 'opencode', worktree: false, approval: 'everywhere', workingDirectory: '/r' });
  });

  test('a member without an agent line leaves command alone, so the launch default applies', () => {
    const out = expand({ member: 'coder-1' }, projectOf());
    expect('command' in out).toBe(false);
  });

  test('what the entry says wins', () => {
    const out = expand({ member: 'reviewer', projectId: 'p', model: 'claude-opus-4-5', command: 'claude', role: 'Reviews only docs', worktree: true }, projectOf());
    expect(out).toMatchObject({ model: 'claude-opus-4-5', command: 'claude', role: 'Reviews only docs', worktree: true });
  });

  test('puts the base context above the entry\'s brief, or makes a brief of it', () => {
    const withBrief = expand({ member: 'coder-1', brief: 'Task: do x.' }, projectOf());
    expect(withBrief.brief).toBe('Own only your files.\n\nTask: do x.');
    const alone = expand({ member: 'coder-2' }, projectOf());
    expect(alone.brief).toBe('You are {{label}} on {{projectName}}: {{role}}. Read {{teamFile}} first. You do your task. You don\'t hand work to other agents; if you need something from another member, tell the orchestrator.\n\nOwn only your files.');
    expect(alone.worktree).toBe(true);
  });

  test('a brief file is read into the brief', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iterm-mcp-expand-'));
    try {
      writeFileSync(join(dir, 'b.md'), 'From a file {{label}}.\n');
      const out = expand({ member: 'coder-1', briefFile: join(dir, 'b.md') }, projectOf());
      expect(out.brief).toBe('Own only your files.\n\nFrom a file {{label}}.');
      expect(out.briefFile).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a member without context leaves the brief alone', () => {
    const out = expand({ member: 'reviewer', brief: 'Review it.' }, projectOf());
    expect(out.brief).toBe('Review it.');
  });

  test('a retired member comes back with its resume info and no new brief', () => {
    const project = projectOf(p => {
      const coder = p.charter!.members[0];
      coder.state = 'retired';
      coder.resume = { agent: 'claude', sessionId: 'uuid-1', branch: 'p/coder-1', retiredAt: '2026-12-11T10:00:00Z', summary: 'Done.' };
    });
    const out = expand({ member: 'coder-1', brief: 'Task' }, project);
    expect(out.resume).toMatchObject({ sessionId: 'uuid-1' });
    expect(out.brief).toBe('Task');
  });

  test('an unknown member lists the team\'s', () => {
    expect(() => expand({ member: 'ghost' }, projectOf())).toThrow(/Unknown team member "ghost".*coder-1, coder-2, reviewer/);
  });

  test('a member needs a project with a charter', () => {
    expect(() => expand({ member: 'coder-1' })).toThrow(/create_project team/);
    expect(() => expand({ member: 'coder-1' }, { id: 'p', name: 'P', createdAt: 'now', sessions: [] })).toThrow(/create_project team/);
  });

  test('an entry without a member is untouched, except for the charter\'s approval mode', () => {
    const plain = { label: 'x', workingDirectory: '/r' };
    expect(expand(plain)).toBe(plain);
    expect(expand(plain, { id: 'p', name: 'P', createdAt: 'now', sessions: [] })).toBe(plain);
    expect(expand(plain, projectOf())).toEqual({ ...plain, approval: 'everywhere' });
  });
});

describe('the communicator\'s destinations', () => {
  const withComm = (front = '') => {
    const parsed = parseTemplate(`---\nformat: 1\nname: t\ndescription: d\napproval: everywhere\n${front}---\n## communicator\nrole: Posts to Slack\nDraft first.\n\n## coder\nrole: Codes\nOwn files.\n`);
    expect(parsed.errors).toEqual([]);
    return { id: 'p', name: 'P', createdAt: 'now', sessions: [], charter: buildCharter(parsed.template!) } as Project;
  };

  test('without destinations the brief says to draft and post nothing', () => {
    const out = expand({ member: 'communicator' }, withComm());
    expect(out.brief).toContain('Draft first.');
    expect(out.brief).toMatch(/Destinations: none are approved\. Draft .* post nothing/);
  });

  test('with destinations the brief lists them and forbids the rest, after the entry\'s own task', () => {
    const out = expand({ member: 'communicator', brief: 'Tell #eng we shipped.' }, withComm('slack-channels: #eng, #ops\njira-epic: ABC-12\njira-may: comment\n'));
    expect(out.brief).toMatch(/^Draft first\.\n\nTell #eng we shipped\.\n\nDestinations the user approved/);
    expect(out.brief).toContain('- Slack: channels #eng, #ops');
    expect(out.brief).toContain('- Jira: epic ABC-12; may comment');
    expect(out.brief).toContain('forbidden by the charter');
  });

  test('other members and a resumed communicator get no destinations text', () => {
    expect(expand({ member: 'coder' }, withComm()).brief).not.toContain('Destinations');
    const project = withComm();
    project.charter!.members[0].state = 'retired';
    project.charter!.members[0].resume = { agent: 'claude', sessionId: 'u', retiredAt: 'then' };
    expect(expand({ member: 'communicator' }, project).brief).toBeUndefined();
  });

  test('what a draft changed is listed with the charter\'s changes', () => {
    const base = parseTemplate(`---\nformat: 1\nname: t\ndescription: d\napproval: everywhere\n---\n## communicator\nrole: Posts\n`).template!;
    const draft = parseTemplate(`---\nformat: 1\nname: t\ndescription: d\napproval: everywhere\nslack-channels: #eng\n---\n## communicator\nrole: Posts\n`).template!;
    expect(buildCharter(draft, base).changes).toEqual(['destinations Slack: channels #eng']);
  });
});
