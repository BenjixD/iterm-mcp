// Worktrees of members: creating them at launch, removing them when a member ends, retiring finished workers.
import type { Member, Project, WorktreeInfo } from '../projects/index.js';

/** The fields of a launch_agents entry that decide its worktree. */
export interface WorktreeSpec {
  /** Wants its own worktree. */
  worktree?: boolean;
  workingDirectory: string;
  projectId?: string;
  label?: string;
}

/** What happened to one member's worktree when its pane closed. */
export interface WorktreeReport {
  label: string;
  status: 'removed' | 'kept';
  /** Why it was kept. */
  reason?: string;
}

/**
 * The entry with `workingDirectory` pointing into a new worktree and `worktree` set to what was made;
 * a relaunch reuses the recorded one. Package C fills this in; the stub leaves the entry as it is.
 */
export async function prepareWorktree<T extends WorktreeSpec>(entry: T): Promise<Omit<T, 'worktree'> & { worktree?: WorktreeInfo }> {
  const { worktree: _wanted, ...rest } = entry;
  return rest;
}

/**
 * Removes the member's worktree if it is clean and pushed, else keeps it and says why.
 * Undefined for a member without one. Package C fills this in.
 */
export async function cleanupWorktree(_member: Member): Promise<WorktreeReport | undefined> {
  return undefined;
}

/**
 * Called when a member's task becomes completed: retires the worker if the charter says so (section 11a).
 * Package C fills this in.
 */
export function maybeRetire(_project: Project, _label: string): void {
  // Stub (seam commit).
}
