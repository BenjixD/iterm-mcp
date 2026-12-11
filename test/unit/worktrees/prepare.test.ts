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

  test('checks an existing branch out instead of creating it (a retired member coming back)', async () => {
    git(t.repo, 'branch', 'feat/coder-1');
    const out = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true });
    expect(git(out.worktree!.path, 'branch', '--show-current').trim()).toBe('feat/coder-1');
  });

  test('a resume names the branch to check out', async () => {
    git(t.repo, 'branch', 'work/x');
    const resume = { agent: 'claude' as const, sessionId: 's', branch: 'work/x', retiredAt: 'now' };
    const out = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, resume });
    expect(out.worktree?.branch).toBe('work/x');
  });

  test('fails with the reason when the branch is checked out elsewhere', async () => {
    const other = t.addWorktree('elsewhere');
    git(other.path, 'checkout', '-b', 'feat/coder-1');
    await expect(prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true })).rejects.toThrow(/already (checked out|used by worktree)/);
  });

  test('fails outside a git repository', async () => {
    const plain = join(t.root, 'plain');
    mkdirSync(plain);
    await expect(prepareWorktreeWith({ workingDirectory: plain, label: 'coder-1', worktree: true })).rejects.toThrow(/not in a git repository/);
  });

  test('does not take over the worktree of a member of another project', async () => {
    const first = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true });
    const usedBy = (path: string, projectId: string | undefined) => path === first.worktree!.path && projectId !== 'old' ? 'Old project' : undefined;
    await expect(prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true, projectId: 'new' }, { usedBy })).rejects.toThrow(/worktree of a member of Old project/);
  });

  test('fails without a label', async () => {
    await expect(prepareWorktreeWith({ workingDirectory: t.repo, worktree: true })).rejects.toThrow(/needs a label/);
  });

  test('fails when the path is taken by something that is not a worktree', async () => {
    mkdirSync(join(t.root, 'repo-wt', 'coder-1'), { recursive: true });
    await expect(prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true })).rejects.toThrow(/not a worktree/);
  });

  test('a worktree left by an earlier launch of the same label is reused', async () => {
    const first = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true });
    writeFileSync(join(first.workingDirectory, 'wip.txt'), 'dirty');
    const again = await prepareWorktreeWith({ workingDirectory: t.repo, label: 'coder-1', worktree: true });
    expect(again.worktree).toEqual(first.worktree);
    expect(existsSync(join(first.workingDirectory, 'wip.txt'))).toBe(true);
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
