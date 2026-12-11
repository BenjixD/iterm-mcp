// Fills a launch_agents entry from the charter member it names.
import type { ApprovalMode, Project, ResumeInfo, RoleKind } from '../projects/index.js';

/** The fields of a launch_agents entry that the team decides. */
interface MemberSpec {
  /** A charter member id (`coder-1`): its role, model, agent, approval and worktree fill what the entry leaves out. */
  member?: string;
  /** Wants its own git worktree. */
  worktree?: boolean;
  projectId?: string;
  label?: string;
  role?: string;
  roleKind?: RoleKind;
  model?: string;
  command?: string;
  approval?: ApprovalMode;
  resume?: ResumeInfo;
}

/**
 * The entry with the charter member's values filled in (explicit entry fields win), the charter's approval mode,
 * `resume` for a retired member. Throws for an unknown member. Package A fills this in.
 */
export function expandMember<T extends MemberSpec>(entry: T, _project?: Project): T {
  return entry;
}
