// Runs git for the worktree code: no shell, a time limit on every call.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const GIT_TIMEOUT_MS = 10_000;

interface GitResult {
  ok: boolean;
  stdout: string;
  /** Why it failed: git's own message, or that it timed out. */
  error?: string;
}

/** Runs `git <args>` in `cwd`. Replaceable in tests. */
export type Git = (cwd: string, args: string[]) => Promise<GitResult>;

/** The line of git's stderr that says what went wrong (`fatal: ...`), else its first line. */
function reasonOf(stderr: string): string {
  const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean);
  return (lines.find(line => /^(fatal|error):/.test(line)) ?? lines[0] ?? '').replace(/^(fatal|error):\s*/, '');
}

export const runGit: Git = (cwd, args) =>
  new Promise(resolve => {
    execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
      if (!error) return resolve({ ok: true, stdout });
      const timedOut = (error as { killed?: boolean }).killed === true;
      resolve({ ok: false, stdout, error: timedOut ? `git ${args[0]} timed out after ${GIT_TIMEOUT_MS / 1000} s` : reasonOf(stderr) || error.message.split('\n')[0] });
    });
  });

export interface ListedWorktree {
  /** Resolved (symlinks followed). */
  path: string;
  /** Short branch name; absent for a detached HEAD. */
  branch?: string;
  locked: boolean;
  /** The main checkout, which is never removed. */
  main: boolean;
}

/** A path with symlinks followed (macOS temp folders live behind one), or as given if it does not exist. */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** `git worktree list --porcelain` of the repository at `repo`; the first entry is the main checkout. */
export async function listWorktrees(git: Git, repo: string): Promise<{ worktrees: ListedWorktree[] } | { error: string }> {
  const result = await git(repo, ['worktree', 'list', '--porcelain']);
  if (!result.ok) return { error: result.error ?? 'git worktree list failed' };
  const worktrees = result.stdout.split(/\n\s*\n/).flatMap((block, index): ListedWorktree[] => {
    const lines = block.split('\n');
    const path = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length);
    if (!path) return [];
    const ref = lines.find(line => line.startsWith('branch '))?.slice('branch '.length);
    return [{
      path: realPath(path),
      ...(ref ? { branch: ref.replace(/^refs\/heads\//, '') } : {}),
      locked: lines.some(line => line === 'locked' || line.startsWith('locked ')),
      main: index === 0,
    }];
  });
  return { worktrees };
}
