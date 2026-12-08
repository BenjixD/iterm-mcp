import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import { slugify } from '../../../src/shared/ids.js';
import { TokenStore } from '../../../src/auth/TokenStore.js';

let home: string;
let store: ProjectStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-test-'));
  store = new ProjectStore(home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('ProjectStore', () => {
  test('creates projects with unique slug ids and persists them', () => {
    const a = store.create({ name: 'Payments Revamp', description: 'x' });
    const b = store.create({ name: 'Payments Revamp' });
    expect(a.id).toBe('payments-revamp');
    expect(b.id).toBe('payments-revamp-2');
    expect(new ProjectStore(home).list().map(p => p.id)).toEqual(['payments-revamp', 'payments-revamp-2']);
  });

  test('rejects empty names and unknown projects', () => {
    expect(() => store.create({ name: '  ' })).toThrow('Project name is required');
    expect(() => store.requireProject('nope')).toThrow('Unknown project: nope');
  });

  test('adds, updates and removes sessions', () => {
    const p = store.create({ name: 'P' });
    store.addSession(p.id, { sessionId: 'S1', label: 'api', kind: 'agent', workingDirectory: '/r/api' });
    const updated = store.addSession(p.id, { sessionId: 'S1', label: 'api-v2', notes: 'owns auth' });
    expect(updated).toMatchObject({ sessionId: 'S1', label: 'api-v2', kind: 'agent', workingDirectory: '/r/api', notes: 'owns auth' });
    expect(store.get(p.id)!.sessions).toHaveLength(1);

    expect(store.removeSession(p.id, 'S1')).toBe(true);
    expect(store.removeSession(p.id, 'S1')).toBe(false);
  });

  test('a session moves when added to a different project', () => {
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    store.addSession(a.id, { sessionId: 'S1', label: 'x' });
    store.addSession(b.id, { sessionId: 'S1', label: 'x' });
    expect(store.get(a.id)!.sessions).toHaveLength(0);
    expect(store.get(b.id)!.sessions).toHaveLength(1);
  });

  test('deletes projects', () => {
    const p = store.create({ name: 'P' });
    store.delete(p.id);
    expect(store.list()).toEqual([]);
  });

  describe('deleting a project and its folder', () => {
    test('old remote tokens do not come back when a project of the same name is created', () => {
      const tokens = new TokenStore(home);
      const p = store.create({ name: 'Team' });
      const token = tokens.issue(p.id, 'guest');
      expect(tokens.resolve(p.id, token)).toBe('guest');
      store.delete(p.id);
      const again = store.create({ name: 'Team' });
      expect(again.id).toBe(p.id);
      expect(tokens.resolve(again.id, token)).toBeUndefined();
      expect(tokens.has(again.id, 'guest')).toBe(false);
    });

    test('moves the whole folder to archive/<id>-<timestamp>', () => {
      const p = store.create({ name: 'Team' });
      const dir = join(home, 'projects', p.id);
      new TokenStore(home).issue(p.id, 'guest');
      mkdirSync(join(dir, 'tasks'), { recursive: true });
      writeFileSync(join(dir, 'tasks', 'T-1.json'), '{}');
      writeFileSync(join(dir, 'events.jsonl'), 'e\n');
      const { archivedTo } = store.delete(p.id);
      expect(existsSync(dir)).toBe(false);
      expect(archivedTo).toMatch(/archive[\\/]team-\d{4}-\d{2}-\d{2}T[\d-]+Z$/);
      expect(readdirSync(join(home, 'archive'))).toHaveLength(1);
      for (const f of ['TEAM.md', 'events.jsonl', join('tasks', 'T-1.json'), join('a2a', 'tokens.json')]) expect(existsSync(join(archivedTo!, f))).toBe(true);
    });

    test('deleting twice in a row archives to two folders', () => {
      const first = store.create({ name: 'Team' });
      const a = store.delete(first.id).archivedTo;
      const second = store.create({ name: 'Team' });
      const b = store.delete(second.id).archivedTo;
      expect(a).not.toBe(b);
      expect(readdirSync(join(home, 'archive'))).toHaveLength(2);
    });

    test('create never reuses a folder that exists without a registry entry', () => {
      mkdirSync(join(home, 'projects', 'team'), { recursive: true });
      mkdirSync(join(home, 'projects', 'team-2'), { recursive: true });
      expect(store.create({ name: 'Team' }).id).toBe('team-3');
      expect(store.create({ name: 'Team' }).id).toBe('team-4');
    });
  });

  test('slugify', () => {
    expect(slugify('Café API / Auth!')).toBe('cafe-api-auth');
    expect(slugify('!!!')).toBe('item');
  });
});

describe('derived files are regenerated only where needed', () => {
  const dirOf = (id: string) => join(home, 'projects', id);
  const OLD = new Date('2020-01-01T00:00:00Z');

  test('a change to one project leaves the other projects\' files alone', () => {
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    rmSync(store.teamFilePath(b.id));
    rmSync(join(dirOf(b.id), 'context.json'));
    store.addSession(a.id, { sessionId: 'S1', label: 'api', kind: 'agent' });
    store.setContext(a.id, 'ctx');
    expect(existsSync(store.teamFilePath(b.id))).toBe(false);
    expect(existsSync(join(dirOf(b.id), 'context.json'))).toBe(false);
    expect(readFileSync(store.teamFilePath(a.id), 'utf8')).toContain('| api |');
  });

  test('moving a session regenerates both projects, deleting a project touches no other', () => {
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    store.addSession(a.id, { sessionId: 'S1', label: 'api', kind: 'agent' });
    expect(readFileSync(store.teamFilePath(a.id), 'utf8')).toContain('| api |');
    store.addSession(b.id, { sessionId: 'S1', label: 'api', kind: 'agent' });
    expect(readFileSync(store.teamFilePath(a.id), 'utf8')).not.toContain('| api |');
    expect(readFileSync(store.teamFilePath(b.id), 'utf8')).toContain('| api |');
    rmSync(store.teamFilePath(b.id));
    store.delete(a.id);
    expect(existsSync(store.teamFilePath(b.id))).toBe(false);
  });

  test('agent records change the registry only', () => {
    const p = store.create({ name: 'P' });
    rmSync(store.teamFilePath(p.id));
    rmSync(join(dirOf(p.id), 'context.json'));
    store.recordAgent({ agentSessionId: 'ses_1', sessionId: 'S1', projectId: p.id });
    expect(store.findAgent('ses_1')?.sessionId).toBe('S1');
    store.forgetAgentPanes(['S1']);
    expect(store.agents()).toEqual([]);
    expect(existsSync(store.teamFilePath(p.id))).toBe(false);
    expect(existsSync(join(dirOf(p.id), 'context.json'))).toBe(false);
  });

  test('TEAM.md is written only when its content changed', () => {
    const p = store.create({ name: 'P', context: 'same' });
    const file = store.teamFilePath(p.id);
    utimesSync(file, OLD, OLD);
    store.setContext(p.id, 'same');
    expect(statSync(file).mtimeMs).toBe(OLD.getTime());
    store.setContext(p.id, 'different');
    expect(statSync(file).mtimeMs).toBeGreaterThan(OLD.getTime());
    expect(readFileSync(file, 'utf8')).toContain('different');
  });

  test('a project loaded without a contextId gets its files written', () => {
    const p = store.create({ name: 'P' });
    const data = JSON.parse(readFileSync(join(home, 'projects.json'), 'utf8'));
    delete data.projects[0].contextId;
    writeFileSync(join(home, 'projects.json'), JSON.stringify(data));
    rmSync(join(dirOf(p.id), 'context.json'));
    const loaded = new ProjectStore(home).get(p.id);
    expect(JSON.parse(readFileSync(join(dirOf(p.id), 'context.json'), 'utf8')).contextId).toBe(loaded!.contextId);
  });
});

describe('project contextId', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  test('every new project gets its own UUID, kept across loads', () => {
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    expect(a.contextId).toMatch(UUID);
    expect(b.contextId).toMatch(UUID);
    expect(a.contextId).not.toBe(b.contextId);
    store.addSession(a.id, { sessionId: 'S1', label: 'x' });
    expect(new ProjectStore(home).get(a.id)!.contextId).toBe(a.contextId);
  });

  test('projects saved before it existed get one on load, saved and written out', () => {
    const old = { id: 'old', name: 'Old', createdAt: '2026-01-01T00:00:00.000Z', sessions: [{ sessionId: 'S1', label: 'p1', kind: 'agent', role: 'Does p1', addedAt: '' }] };
    const keeper = { id: 'new', name: 'New', contextId: '11111111-1111-4111-8111-111111111111', createdAt: '', sessions: [] };
    writeFileSync(join(home, 'projects.json'), JSON.stringify({ version: 1, projects: [old, keeper] }));

    const first = new ProjectStore(home).get('old')!;
    expect(first.contextId).toMatch(UUID);
    expect(new ProjectStore(home).get('old')!.contextId).toBe(first.contextId);
    expect(JSON.parse(readFileSync(join(home, 'projects.json'), 'utf8')).projects[0].contextId).toBe(first.contextId);
    expect(new ProjectStore(home).get('new')!.contextId).toBe('11111111-1111-4111-8111-111111111111');

    const context = JSON.parse(readFileSync(join(home, 'projects', 'old', 'context.json'), 'utf8'));
    expect(context.contextId).toBe(first.contextId);
    expect(existsSync(join(home, 'projects', 'old', 'agents', 'p1', 'agent-card.json'))).toBe(true);
    expect(readFileSync(join(home, 'projects', 'old', 'TEAM.md'), 'utf8')).toContain('## A2A');
  });
});
