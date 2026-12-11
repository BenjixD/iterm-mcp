// Gives a launch_agents entry its own git worktree: `<repo parent>/<repo>-wt/<label>` on branch `feat/<label>`.
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { Project, ResumeInfo, WorktreeInfo } from '../projects/index.js';
import { expandHome } from '../shared/index.js';
import { isInside } from './cleanup.js';
import { type Git, listWorktrees, realPath, runGit } from './git.js';

/** The fields of a launch_agents entry that decide its worktree. */
export interface WorktreeSpec {
  /** Wants its own worktree. */
  worktree?: boolean;
  workingDirectory: string;
  projectId?: string;
  label?: string;
  /** A retired member coming back: its branch is checked out again. */
  resume?: ResumeInfo;
}

export interface PrepareDeps {
  git?: Git;
  /** The project an entry registers in, to find the worktree its member already has. */
  project?: (projectId: string) => Project | undefined;
  /** The name of another project whose member works in `path`, if any: its worktree is not taken over. */
  usedBy?: (path: string, projectId: string | undefined) => string | undefined;
}

const firstLine = (text: string | undefined): string => (text ?? '').split('\n')[0].trim();

/**
 * The entry with `workingDirectory` pointing into its worktree and `worktree`
 * set to what was made. A member that already has a worktree (a relaunch, or a
 * second launch of the same label) reuses it and never runs `git worktree add`
 * again, so a dirty tree survives. A new worktree starts from the HEAD of the
 * entry's directory (for stacked work, point it at the worktree with the base);
 * a branch that exists is checked out as it is. Throws, with the reason, when
 * the entry has no label, is not in a git repository, or git refuses.
 */
export async function prepareWorktreeWith<T extends WorktreeSpec>(entry: T, deps: PrepareDeps = {}): Promise<Omit<T, 'worktree'> & { worktree?: WorktreeInfo }> {
  const { worktree: wanted, ...rest } = entry;
  if (!wanted) return rest;
  const git = deps.git ?? runGit;
  const label = entry.label?.trim();
  if (!label) throw new Error('A worktree needs a label (or a member): it names the directory and the branch.');
  const directory = resolve(expandHome(entry.workingDirectory));
  if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error(`workingDirectory does not exist or is not a directory: ${directory}`);

  const recorded = entry.projectId ? deps.project?.(entry.projectId)?.sessions.find(member => member.label === label)?.worktree : undefined;
  if (recorded && existsSync(recorded.path)) {
    return { ...rest, workingDirectory: isInside(directory, recorded.path) ? directory : recorded.path, worktree: recorded };
  }

  const top = await git(directory, ['rev-parse', '--show-toplevel']);
  const common = await git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!top.ok || !common.ok) throw new Error(`${directory} is not in a git repository, so ${label} cannot have a worktree: ${firstLine(top.error ?? common.error)}`);
  if (basename(common.stdout.trim()) !== '.git') throw new Error(`${directory} is in a bare repository, which can't host worktrees here.`);
  const repo = dirname(common.stdout.trim());
  const path = join(dirname(repo), `${basename(repo)}-wt`, label);
  const branch = entry.resume?.branch ?? `feat/${label}`;
  const subdirectory = relative(realPath(top.stdout.trim()), realPath(directory));
  const info: WorktreeInfo = { path, branch, repo };
  const workingDirectory = subdirectory ? join(path, subdirectory) : path;

  const user = deps.usedBy?.(path, entry.projectId);
  if (user) throw new Error(`${path} is the worktree of a member of ${user}, and so is branch ${branch}. Use another label.`);

  const listed = await listWorktrees(git, repo);
  if ('error' in listed) throw new Error(`Could not list the worktrees of ${repo}: ${listed.error}`);
  const existing = listed.worktrees.find(item => item.path === realPath(path));
  if (existing) {
    // Left by an earlier launch that did not get as far as registering: usable if it is this branch.
    if (existing.branch !== branch) throw new Error(`${path} is already a worktree${existing.branch ? ` on branch ${existing.branch}` : ''}, not on ${branch}. Remove it or pick another label.`);
    return { ...rest, workingDirectory, worktree: info };
  }
  if (existsSync(path)) throw new Error(`${path} already exists and is not a worktree of ${repo}. Move it or pick another label.`);

  const branchExists = (await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
  const added = await git(directory, branchExists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path]);
  if (!added.ok) throw new Error(`git worktree add failed for ${label}: ${firstLine(added.error)}`);
  return { ...rest, workingDirectory, worktree: info };
}
