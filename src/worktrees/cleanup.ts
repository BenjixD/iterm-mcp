// Removes a member's git worktree when that loses nothing: clean, pushed, not in use. Deterministic, no model.
import { existsSync } from 'node:fs';
import { sep } from 'node:path';
import type { WorktreeInfo } from '../projects/index.js';
import { type Git, listWorktrees, realPath, runGit } from './git.js';

export interface CleanupOptions {
  /** Working directories of the other members: none may be inside the worktree. */
  otherDirectories?: string[];
  git?: Git;
}

export const isInside = (directory: string, parent: string): boolean => {
  const dir = realPath(directory);
  const root = realPath(parent);
  return dir === root || dir.startsWith(root + sep);
};

/**
 * Why the worktree must stay, or undefined when it can go. All required: a
 * linked, unlocked worktree of its repo; no other member working inside it;
 * nothing uncommitted (untracked files count); its HEAD is what `origin` has
 * for its branch; and every git call answers in time.
 */
export async function worktreeBlocker(worktree: WorktreeInfo, options: CleanupOptions = {}): Promise<string | undefined> {
  const git = options.git ?? runGit;
  if (!existsSync(worktree.repo)) return `its repository ${worktree.repo} is gone`;
  if (!existsSync(worktree.path)) return undefined;

  const listed = await listWorktrees(git, worktree.repo);
  if ('error' in listed) return `could not list the worktrees: ${listed.error}`;
  const entry = listed.worktrees.find(item => item.path === realPath(worktree.path));
  if (!entry || entry.main) return 'it is not a linked worktree of its repository';
  if (entry.locked) return 'the worktree is locked';

  const busy = (options.otherDirectories ?? []).find(directory => isInside(directory, worktree.path));
  if (busy) return `another member works in it (${busy})`;

  const status = await git(worktree.path, ['status', '--porcelain']);
  if (!status.ok) return `could not read its status: ${status.error}`;
  if (status.stdout.trim()) return 'it has uncommitted or untracked files: commit them (or discard them) first';

  const head = await git(worktree.path, ['rev-parse', 'HEAD']);
  if (!head.ok) return `could not read its HEAD: ${head.error}`;
  const remote = await git(worktree.path, ['ls-remote', '--heads', 'origin', worktree.branch]);
  const pushed = remote.ok ? remote.stdout.split('\n').map(line => line.split('\t')).find(([, ref]) => ref === `refs/heads/${worktree.branch}`)?.[0] : undefined;
  if (pushed && pushed === head.stdout.trim()) return undefined;
  if (await mergedIntoDefault(git, worktree.path)) return undefined;
  if (!remote.ok) return `could not ask origin about ${worktree.branch}: ${remote.error}`;
  if (!pushed) return `branch ${worktree.branch} is not on origin: push it`;
  return `origin's ${worktree.branch} is not at the worktree's HEAD: push it`;
}

/**
 * Whether everything on HEAD is already in origin's default branch (merged, and
 * the branch since deleted there): HEAD is an ancestor of it, or every commit
 * of HEAD has a patch-equivalent in it (`git cherry`, which sees a rebase merge
 * but not a squash). Refreshes that one branch first; if that fails, the local
 * remote-tracking ref is used, which can only be older, so it errs towards keeping.
 */
async function mergedIntoDefault(git: Git, path: string): Promise<boolean> {
  const symbolic = await git(path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const candidates = symbolic.ok && symbolic.stdout.trim() ? [symbolic.stdout.trim()] : ['origin/main', 'origin/master'];
  for (const upstream of candidates) {
    if (!(await git(path, ['rev-parse', '--verify', '--quiet', upstream])).ok) continue;
    await git(path, ['fetch', '--quiet', 'origin', upstream.replace(/^origin\//, '')]);
    if ((await git(path, ['merge-base', '--is-ancestor', 'HEAD', upstream])).ok) return true;
    const cherry = await git(path, ['cherry', upstream, 'HEAD']);
    if (cherry.ok && !cherry.stdout.split('\n').some(line => line.startsWith('+'))) return true;
    return false;
  }
  return false;
}

export interface CleanupOutcome {
  label: string;
  removed: boolean;
  /** Why it was kept, or a note on a removal. */
  reason?: string;
}

/** Removes the worktree if `worktreeBlocker` finds nothing: `git worktree remove` (never --force), then `prune`. Branches stay. */
export async function removeWorktree(label: string, worktree: WorktreeInfo, options: CleanupOptions = {}): Promise<CleanupOutcome> {
  const git = options.git ?? runGit;
  const blocker = await worktreeBlocker(worktree, options);
  if (blocker) return { label, removed: false, reason: blocker };
  if (!existsSync(worktree.path)) {
    await git(worktree.repo, ['worktree', 'prune']);
    return { label, removed: true, reason: 'the directory was already gone' };
  }
  const removed = await git(worktree.repo, ['worktree', 'remove', worktree.path]);
  if (!removed.ok) return { label, removed: false, reason: `git worktree remove failed: ${removed.error}` };
  await git(worktree.repo, ['worktree', 'prune']);
  return { label, removed: true };
}
