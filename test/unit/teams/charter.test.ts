import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Charter, type Member, ProjectStore } from '../../../src/projects/index.js';
import { buildCharter, markCharterMember } from '../../../src/teams/index.js';
import { parseTemplate } from '../../../src/teams/format.js';

const shipped = (name: string) => readFileSync(fileURLToPath(new URL(`../../../templates/${name}.md`, import.meta.url)), 'utf8');
const template = (name: string) => parseTemplate(shipped(name)).template!;

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-charter-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('buildCharter', () => {
  test('copies the settings and members of a template, all planned', () => {
    const charter = buildCharter(template('full-team'), undefined, '2026-12-11T14:02:00.000Z');
    expect(charter).toMatchObject({ template: 'full-team', approval: 'orchestrator-only', retire: 'close', external: 'ask', externalTools: ['slack', 'atlassian'], externalRead: [], approvedAt: '2026-12-11T14:02:00.000Z' });
    expect(charter.rules).toContain('Nothing merges');
    expect(charter.changes).toBeUndefined();
    expect(charter.members).toHaveLength(9);
    expect(charter.members.every(m => m.state === 'planned')).toBe(true);
    expect(charter.members.find(m => m.id === 'coder-1')).toMatchObject({ kind: 'developer', agent: 'claude', worktree: true, context: expect.stringContaining('Own only the files') });
  });

  test('a draft records what it changed against the installed template', () => {
    const base = template('full-team');
    const draft = parseTemplate(shipped('full-team')
      .replace(/\n## reviewer x2[\s\S]*?(?=\n## watcher)/, '\n## reviewer\nrole: Reviews coders\' PRs\nmodel: openai/gpt-5.6-sol\nagent: opencode\nchecks: coder-1, coder-2, coder-3\n')
      .replace('approval: orchestrator-only', 'approval: everywhere')).template!;
    expect(buildCharter(draft, base).changes).toEqual(['1 reviewer removed', 'approval: orchestrator-only → everywhere']);
  });

  test('a fallback to Claude shows as a change', () => {
    const base = template('full-team');
    const draft = parseTemplate(shipped('full-team').replace(/## research-adversary\n([\s\S]*?)model: openai\/gpt-5.6-sol\nagent: opencode\n/, '## research-adversary\n$1')).template!;
    expect(buildCharter(draft, base).changes).toEqual(['research-adversary model: openai/gpt-5.6-sol → default', 'research-adversary agent: opencode → claude']);
  });
});

describe('markCharterMember', () => {
  const withCharter = (): string => {
    const project = store.create({ name: 'demo', charter: buildCharter(template('solo-review')) });
    return project.id;
  };
  const stateOf = (id: string, label: string) => store.get(id)!.charter!.members.find(m => m.id === label)?.state;

  test('sets the state of a listed member', () => {
    const id = withCharter();
    markCharterMember(id, 'coder', 'active', store);
    expect(stateOf(id, 'coder')).toBe('active');
    markCharterMember(id, 'coder', 'retired', store);
    expect(stateOf(id, 'coder')).toBe('retired');
  });

  test('stores resume info when retired and clears it when active again', () => {
    const id = withCharter();
    const resume = { agent: 'claude' as const, sessionId: 'uuid-1', branch: 'feat/coder', retiredAt: '2026-12-11T10:00:00Z' };
    markCharterMember(id, 'coder', 'retired', store, resume);
    expect(store.get(id)!.charter!.members[0]).toMatchObject({ state: 'retired', resume });
    markCharterMember(id, 'coder', 'active', store);
    expect(store.get(id)!.charter!.members[0].resume).toBeUndefined();
  });

  test('appends a launched member the charter does not list', () => {
    const id = withCharter();
    const extra = { label: 'extra', role: 'Helps', roleKind: 'research', model: 'claude-opus-4-5', command: 'claude' } as Member;
    markCharterMember(id, 'extra', 'active', store, undefined, extra);
    expect(store.get(id)!.charter!.members.find(m => m.id === 'extra')).toMatchObject({ role: 'Helps', kind: 'research', model: 'claude-opus-4-5', agent: 'claude', state: 'active', worktree: false });
  });

  test('ignores an unlisted label without details, and a project without a charter', () => {
    const id = withCharter();
    markCharterMember(id, 'other', 'active', store);
    expect(store.get(id)!.charter!.members.map(m => m.id)).toEqual(['coder', 'reviewer']);
    const plain = store.create({ name: 'plain' });
    markCharterMember(plain.id, 'coder', 'active', store);
    expect(store.get(plain.id)!.charter).toBeUndefined();
  });

  test('the charter survives the registry round trip and renders in TEAM.md', () => {
    const id = withCharter();
    const charter: Charter = store.get(id)!.charter!;
    expect(charter.members[1]).toMatchObject({ id: 'reviewer', start: 'on-demand', checks: ['coder'] });
    expect(readFileSync(store.teamFilePath(id), 'utf8')).toContain('## Charter');
  });
});
