import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Project } from '../../../src/projects/index.js';
import { prepareWorktreeWith } from '../../../src/worktrees/prepare.js';
import { git, makeRepo, type TestRepo } from '../../helpers/gitRepo.js';

let t: TestRepo;
beforeEach(() => { t = makeRepo(); });
afterEach(() => t.dispose());

describe('prepareWorktreeWith', () => {
  test('an entry that does not want a worktree comes back as it was', async () => {
    const entry = { workingDirectory: t.repo, label: 'coder-1' };
    expect(await prepareWorktreeWith(entry)).toEqual(entry);
    expect(existsSync(join(t.root, 'repo-wt'))).toBe(false);
  });

  test('adds <repo>-wt/<label> on feat/<label> from the HEAD of the directory', async () => {
    const out = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true });
    const path = join(t.root, 'repo-wt', 'coder-1');
    expect(out.workingDirectory).toBe(path);
    expect(out.worktree).toEqual({ path, branch: 'feat/coder-1', repo: t.repo });
    expect(git(path, 'branch', '--show-current').trim()).toBe('feat/coder-1');
    expect(git(path, 'rev-parse', 'HEAD')).toBe(git(t.repo, 'rev-parse', 'HEAD'));
  });

  test('stacked work: a worktree made from another worktree starts at its HEAD and lands next to the main checkout', async () => {
    const base = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'base', worktree: true });
    writeFileSync(join(base.workingDirectory, 'base.txt'), 'x');
    git(base.workingDirectory, 'add', '.');
    git(base.workingDirectory, 'commit', '-m', 'base');
    const next = await prepareWorktreeWith({ workingDirectory: base.workingDirectory, label: 'next', worktree: true });
    expect(next.worktree).toMatchObject({ path: join(t.root, 'repo-wt', 'next'), repo: t.repo });
    expect(existsSync(join(next.workingDirectory, 'base.txt'))).toBe(true);
  });

  test('keeps the subdirectory of a monorepo', async () => {
    mkdirSync(join(t.repo, 'pkg'));
    writeFileSync(join(t.repo, 'pkg', 'p.txt'), 'p');
    git(t.repo, 'add', '.');
    git(t.repo, 'commit', '-m', 'pkg');
    const out = await prepareWorktreeWith({ workingDirectory: join(t.repo, 'pkg'), label: 'coder-1', worktree: true });
    expect(out.workingDirectory).toBe(join(t.root, 'repo-wt', 'coder-1', 'pkg'));
    expect(out.worktree?.path).toBe(join(t.root, 'repo-wt', 'coder-1'));
  });

  const project = (id: string, sessions: unknown[] = []) => ({ id, sessions }) as unknown as Project;

  test('never silently reuses a branch: an existing feat/<label> makes it feat/<project>-<label> at its own path', async () => {
    git(t.repo, 'branch', 'feat/coder-1');
    const out = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, projectId: 'demo' }, { project: id => project(id) });
    expect(out.worktree).toEqual({ path: join(t.root, 'repo-wt', 'demo-coder-1'), branch: 'feat/demo-coder-1', repo: t.repo });
    expect(git(out.worktree!.path, 'branch', '--show-current').trim()).toBe('feat/demo-coder-1');
  });

  test('a path held by an earlier worktree also moves to the second name, and a second launch of the same label fails', async () => {
    const first = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, projectId: 'a' }, { project: id => project(id) });
    const second = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, projectId: 'b' }, { project: id => project(id) });
    expect(first.worktree!.branch).toBe('feat/coder-1');
    expect(second.worktree!.branch).toBe('feat/b-coder-1');
    await expect(prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, projectId: 'b' }, { project: id => project(id) })).rejects.toThrow(/No worktree for coder-1: .*in use.*in use/);
  });

  test('without a project there is no second name: it fails and says why', async () => {
    git(t.repo, 'branch', 'feat/coder-1');
    await expect(prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true })).rejects.toThrow(/branch feat\/coder-1 exists.*no second name/);
  });

  test('a resume names the branch to check out', async () => {
    git(t.repo, 'branch', 'work/x');
    const resume = { agent: 'claude' as const, sessionId: 's', branch: 'work/x', retiredAt: 'now' };
    const out = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, resume });
    expect(out.worktree?.branch).toBe('work/x');
  });

  test('fails outside a git repository', async () => {
    const plain = join(t.root, 'plain');
    mkdirSync(plain);
    await expect(prepareWorktreeWith({ workingDirectory: plain, label: 'coder-1', worktree: true })).rejects.toThrow(/not in a git repository/);
  });

  test('fails without a label', async () => {
    await expect(prepareWorktreeWith({ workingDirectory: t.repo, worktree: true })).rejects.toThrow(/needs a label/);
  });

  test('a path taken by something that is not a worktree is not used', async () => {
    mkdirSync(join(t.root, 'repo-wt', 'coder-1'), { recursive: true });
    await expect(prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true })).rejects.toThrow(/repo-wt\/coder-1 is in use/);
  });

  test('a member whose recorded worktree directory is gone gets it back on its own branch', async () => {
    const first = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true });
    git(t.repo, 'worktree', 'remove', first.worktree!.path);
    const again = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, projectId: 'p' }, { project: () => project('p', [{ label: 'coder-1', worktree: first.worktree }]) });
    expect(again.worktree).toEqual(first.worktree);
    expect(git(again.worktree!.path, 'branch', '--show-current').trim()).toBe('feat/coder-1');
  });

  test('a member that has a recorded worktree reuses it and never runs worktree add (a relaunch keeps a dirty tree)', async () => {
    const first = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true });
    writeFileSync(join(first.workingDirectory, 'wip.txt'), 'dirty');
    const calls: string[][] = [];
    const project = { id: 'p', sessions: [{ label: 'coder-1', worktree: first.worktree }] } as unknown as Project;
    const out = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, projectId: 'p' }, {
      project: () => project,
      git: async (cwd, args) => { calls.push(args); return { ok: false, stdout: '', error: 'not expected' }; },
    });
    expect(out.worktree).toEqual(first.worktree);
    expect(out.workingDirectory).toBe(first.worktree!.path);
    expect(calls).toEqual([]);
    expect(existsSync(join(first.workingDirectory, 'wip.txt'))).toBe(true);
  });
});
