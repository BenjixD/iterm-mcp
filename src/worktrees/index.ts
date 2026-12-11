// Worktrees of members: creating them at launch, removing them when a member ends, retiring finished workers.
import { type Member, type Project, ProjectStore, type WorktreeInfo } from '../projects/index.js';
import { removeWorktree } from './cleanup.js';
import { realPath } from './git.js';
import { prepareWorktreeWith, type WorktreeSpec } from './prepare.js';
import { noteCompleted } from './retire.js';

export type { WorktreeSpec } from './prepare.js';
export { type RetireContext, retireIfDue } from './retire.js';

/** What happened to one member's worktree when its pane closed. */
export interface WorktreeReport {
  label: string;
  status: 'removed' | 'kept';
  /** Why it was kept. */
  reason?: string;
}

/**
 * The entry with `workingDirectory` pointing into its worktree and `worktree` set to what was made;
 * a member that has one already reuses it. Throws, with the reason, when it cannot be made.
 */
export function prepareWorktree<T extends WorktreeSpec>(entry: T): Promise<Omit<T, 'worktree'> & { worktree?: WorktreeInfo }> {
  const store = new ProjectStore();
  const usedBy = (path: string, projectId: string | undefined) => store.list()
    .find(project => project.id !== projectId && project.sessions.some(member => member.worktree && realPath(member.worktree.path) === realPath(path)))?.name;
  return prepareWorktreeWith(entry, { project: id => store.get(id), usedBy });
}

/**
 * Removes the member's worktree if it is clean and pushed, else keeps it and says why.
 * Undefined for a member without one.
 */
export async function cleanupWorktree(member: Member): Promise<WorktreeReport | undefined> {
  if (!member.worktree) return undefined;
  const others = new ProjectStore().findMembership(member.sessionId)?.project.sessions
    .filter(other => other.sessionId !== member.sessionId)
    .flatMap(other => other.workingDirectory ? [other.workingDirectory] : []);
  const outcome = await removeWorktree(member.label, member.worktree, { otherDirectories: others ?? [] });
  return { label: member.label, status: outcome.removed ? 'removed' : 'kept', ...(outcome.reason ? { reason: outcome.reason } : {}) };
}

/**
 * Called when a member's task becomes completed: notes it for retiring if the charter says so (section 11a).
 * The monitor retires it once its pane has been idle for 60 s (`retireIfDue`).
 */
export function maybeRetire(project: Project, label: string, store: ProjectStore = new ProjectStore()): void {
  noteCompleted(project, label, store);
}
