// A real git repository with a bare "origin" in a temp folder, for the worktree tests.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export interface TestRepo {
  root: string;
  repo: string;
  origin: string;
  /** Adds `<root>/<repo>-wt/<label>` on a new branch `feat/<label>`. */
  addWorktree(label: string): { path: string; branch: string; repo: string };
  dispose(): void;
}

export function makeRepo(): TestRepo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'iterm-mcp-git-')));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(repo, 'init', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  return {
    root,
    repo,
    origin,
    addWorktree(label) {
      const path = join(root, 'repo-wt', label);
      const branch = `feat/${label}`;
      git(repo, 'worktree', 'add', '-b', branch, path);
      return { path, branch, repo };
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
