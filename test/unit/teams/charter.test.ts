import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../../../src/projects/index.js';
import { markCharterMember } from '../../../src/teams/index.js';

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-charter-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A charter written straight into projects.json: the seam has no parser yet. */
function withCharter(projectId: string): void {
  const file = join(home, 'projects.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.projects.find((p: { id: string }) => p.id === projectId).charter = {
    template: 't', approval: 'orchestrator-only', retire: 'close', external: 'ask', externalTools: [], externalRead: [],
    members: [{ id: 'coder-1', role: 'codes', agent: 'claude', worktree: true, checks: [], start: 'now', state: 'planned' }],
  };
  writeFileSync(file, JSON.stringify(data));
}

describe('markCharterMember', () => {
  test('sets the state of a listed member', () => {
    const project = store.create({ name: 'demo' });
    withCharter(project.id);
    markCharterMember(project.id, 'coder-1', 'active', store);
    expect(store.get(project.id)!.charter!.members[0].state).toBe('active');
    markCharterMember(project.id, 'coder-1', 'retired', store);
    expect(store.get(project.id)!.charter!.members[0].state).toBe('retired');
  });

  test('ignores an unlisted label and a project without a charter', () => {
    const plain = store.create({ name: 'plain' });
    markCharterMember(plain.id, 'coder-1', 'active', store);
    expect(store.get(plain.id)!.charter).toBeUndefined();
    const project = store.create({ name: 'demo' });
    withCharter(project.id);
    markCharterMember(project.id, 'other', 'active', store);
    expect(store.get(project.id)!.charter!.members[0].state).toBe('planned');
  });
});
