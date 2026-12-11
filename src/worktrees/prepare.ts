// Gives a launch_agents entry its own git worktree: `<repo parent>/<repo>-wt/<label>` on branch `feat/<label>`, or `<project>-<label>` for both when those are taken.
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
}

const firstLine = (text: string | undefined): string => (text ?? '').split('\n')[0].trim();

/**
 * The entry with `workingDirectory` pointing into its worktree and `worktree`
 * set to what was made. A member that already has a worktree (a relaunch)
 * reuses it and never runs `git worktree add` again, so a dirty tree survives.
 * A new worktree starts from the HEAD of the entry's directory (for stacked
 * work, point it at the worktree with the base). A branch is never silently
 * reused: if `feat/<label>` (or its path) exists, `feat/<project>-<label>` is
 * tried, and if that is taken too the launch fails. Only a member coming back
 * (its recorded branch, or `resume.branch`) checks out an existing branch.
 * Throws, with the reason, when the entry has no label, is not in a git
 * repository, or git refuses.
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
  const subdirectory = relative(realPath(top.stdout.trim()), realPath(directory));
  const listed = await listWorktrees(git, repo);
  if ('error' in listed) throw new Error(`Could not list the worktrees of ${repo}: ${listed.error}`);
  const registered = new Set(listed.worktrees.map(item => item.path));
  const branchExists = async (branch: string): Promise<boolean> => (await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
  const folder = join(dirname(repo), `${basename(repo)}-wt`);
  const taken = (path: string): boolean => existsSync(path) || registered.has(realPath(path));

  // A branch is reused only by the member it belongs to: one coming back from retiring, or whose worktree was lost.
  const own = entry.resume?.branch ?? recorded?.branch;
  const projectName = entry.projectId ? deps.project?.(entry.projectId)?.id : undefined;
  const choices: Array<{ path: string; branch: string }> = own
    ? [{ path: recorded?.path ?? join(folder, label), branch: own }, ...(projectName ? [{ path: join(folder, `${projectName}-${label}`), branch: own }] : [])]
    : [{ path: join(folder, label), branch: `feat/${label}` }, ...(projectName ? [{ path: join(folder, `${projectName}-${label}`), branch: `feat/${projectName}-${label}` }] : [])];
  const reasons: string[] = [];
  for (const { path, branch } of choices) {
    if (taken(path)) { reasons.push(`${path} is in use`); continue; }
    const exists = await branchExists(branch);
    if (exists && !own) { reasons.push(`branch ${branch} exists`); continue; }
    if (!exists && own) { reasons.push(`branch ${branch} is gone`); continue; }
    const added = await git(directory, exists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path]);
    if (!added.ok) throw new Error(`git worktree add failed for ${label}: ${firstLine(added.error)}`);
    return { ...rest, workingDirectory: subdirectory ? join(path, subdirectory) : path, worktree: { path, branch, repo } };
  }
  throw new Error(`No worktree for ${label}: ${reasons.join('; ')}.${projectName ? '' : ' (Without a project there is no second name to try.)'} Use another label, or remove what is in the way.`);
}
