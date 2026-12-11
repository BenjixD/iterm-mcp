import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeWorktree } from '../../../src/worktrees/cleanup.js';
import type { Git } from '../../../src/worktrees/git.js';
import { git, makeRepo, type TestRepo } from '../../helpers/gitRepo.js';

let t: TestRepo;
beforeEach(() => { t = makeRepo(); });
afterEach(() => t.dispose());

function commitAndPush(path: string, branch: string, file = 'b.txt'): void {
  writeFileSync(join(path, file), 'b\n');
  git(path, 'add', '.');
  git(path, 'commit', '-m', 'work');
  git(path, 'push', '-u', 'origin', branch);
}

describe('removeWorktree', () => {
  test('removes a clean worktree whose branch is pushed, and keeps the branch', async () => {
    const wt = t.addWorktree('coder-1');
    commitAndPush(wt.path, wt.branch);
    const outcome = await removeWorktree('coder-1', wt);
    expect(outcome).toEqual({ label: 'coder-1', removed: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(git(t.repo, 'branch', '--list', wt.branch)).toContain(wt.branch);
    expect(git(t.repo, 'worktree', 'list')).not.toContain('coder-1');
  });

  test('keeps a worktree with an untracked file', async () => {
    const wt = t.addWorktree('coder-1');
    commitAndPush(wt.path, wt.branch);
    writeFileSync(join(wt.path, 'scratch.txt'), 'x');
    const outcome = await removeWorktree('coder-1', wt);
    expect(outcome.removed).toBe(false);
    expect(outcome.reason).toMatch(/uncommitted or untracked/);
    expect(existsSync(join(wt.path, 'scratch.txt'))).toBe(true);
  });

  test('keeps a worktree with a modified tracked file', async () => {
    const wt = t.addWorktree('coder-1');
    commitAndPush(wt.path, wt.branch);
    writeFileSync(join(wt.path, 'a.txt'), 'changed\n');
    expect((await removeWorktree('coder-1', wt)).removed).toBe(false);
    expect(existsSync(wt.path)).toBe(true);
  });

  test('keeps a branch with commits that was never pushed', async () => {
    const wt = t.addWorktree('coder-1');
    writeFileSync(join(wt.path, 'b.txt'), 'b\n');
    git(wt.path, 'add', '.');
    git(wt.path, 'commit', '-m', 'work');
    const outcome = await removeWorktree('coder-1', wt);
    expect(outcome.removed).toBe(false);
    expect(outcome.reason).toMatch(/not on origin: push it/);
  });

  test('a branch with no commits of its own has nothing to lose', async () => {
    const wt = t.addWorktree('coder-1');
    expect((await removeWorktree('coder-1', wt)).removed).toBe(true);
  });

  describe('already merged into origin/main, branch gone from origin', () => {
    test('a merge commit', async () => {
      const wt = t.addWorktree('coder-1');
      commitAndPush(wt.path, wt.branch);
      git(t.repo, 'fetch', 'origin');
      git(t.repo, 'merge', '--no-ff', '-m', 'merge', `origin/${wt.branch}`);
      git(t.repo, 'push', 'origin', 'main');
      git(t.repo, 'push', 'origin', '--delete', wt.branch);
      expect((await removeWorktree('coder-1', wt)).removed).toBe(true);
    });

    test('a rebase merge (same patches, new commits)', async () => {
      const wt = t.addWorktree('coder-1');
      writeFileSync(join(wt.path, 'b.txt'), 'b\n');
      git(wt.path, 'add', '.');
      git(wt.path, 'commit', '-m', 'work');
      const sha = git(wt.path, 'rev-parse', 'HEAD').trim();
      writeFileSync(join(t.repo, 'other.txt'), 'o\n');
      git(t.repo, 'add', '.');
      git(t.repo, 'commit', '-m', 'other');
      git(t.repo, 'cherry-pick', sha);
      git(t.repo, 'push', 'origin', 'main');
      expect((await removeWorktree('coder-1', wt)).removed).toBe(true);
    });

    test('commits that are not in main still keep it', async () => {
      const wt = t.addWorktree('coder-1');
      commitAndPush(wt.path, wt.branch);
      git(wt.path, 'push', 'origin', '--delete', wt.branch);
      const outcome = await removeWorktree('coder-1', wt);
      expect(outcome.removed).toBe(false);
      expect(outcome.reason).toMatch(/not on origin/);
    });

    test('never forces: an untracked file still keeps it', async () => {
      const wt = t.addWorktree('coder-1');
      writeFileSync(join(wt.path, 'wip.txt'), 'x');
      expect((await removeWorktree('coder-1', wt)).removed).toBe(false);
    });
  });

  test('keeps a branch with commits origin does not have', async () => {
    const wt = t.addWorktree('coder-1');
    commitAndPush(wt.path, wt.branch);
    writeFileSync(join(wt.path, 'c.txt'), 'c\n');
    git(wt.path, 'add', '.');
    git(wt.path, 'commit', '-m', 'more');
    const outcome = await removeWorktree('coder-1', wt);
    expect(outcome.removed).toBe(false);
    expect(outcome.reason).toMatch(/not at the worktree's HEAD/);
  });

  test('keeps a locked worktree', async () => {
    const wt = t.addWorktree('coder-1');
    commitAndPush(wt.path, wt.branch);
    git(t.repo, 'worktree', 'lock', wt.path);
    const outcome = await removeWorktree('coder-1', wt);
    expect(outcome).toMatchObject({ removed: false, reason: 'the worktree is locked' });
  });

  test('keeps a worktree another member works in', async () => {
    const wt = t.addWorktree('coder-1');
    commitAndPush(wt.path, wt.branch);
    const outcome = await removeWorktree('coder-1', wt, { otherDirectories: [join(wt.path, 'sub')] });
    expect(outcome.removed).toBe(false);
    expect(outcome.reason).toMatch(/another member works in it/);
  });

  test('never removes the main checkout', async () => {
    const outcome = await removeWorktree('x', { path: t.repo, branch: 'main', repo: t.repo });
    expect(outcome).toMatchObject({ removed: false, reason: 'it is not a linked worktree of its repository' });
    expect(existsSync(t.repo)).toBe(true);
  });

  test('keeps it when git does not answer in time', async () => {
    const wt = t.addWorktree('coder-1');
    commitAndPush(wt.path, wt.branch);
    const slow: Git = async (cwd, args) => args[0] === 'ls-remote' ? { ok: false, stdout: '', error: 'git ls-remote timed out after 10 s' } : (await import('../../../src/worktrees/git.js')).runGit(cwd, args);
    const outcome = await removeWorktree('coder-1', wt, { git: slow });
    expect(outcome.removed).toBe(false);
    expect(outcome.reason).toMatch(/timed out/);
    expect(existsSync(wt.path)).toBe(true);
  });

  test('a directory that is already gone counts as removed and is pruned', async () => {
    const wt = t.addWorktree('coder-1');
    commitAndPush(wt.path, wt.branch);
    git(t.repo, 'worktree', 'remove', wt.path);
    expect(await removeWorktree('coder-1', wt)).toMatchObject({ removed: true });
  });
});
