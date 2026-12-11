// Fills a launch_agents entry from the charter member it names.
import { readTextFile } from '../shared/index.js';
import { type ApprovalMode, destinationsBrief, type Project, type ResumeInfo, type RoleKind, WORKERS_DONT_ORCHESTRATE } from '../projects/index.js';

/** The fields of a launch_agents entry that the team decides. */
interface MemberSpec {
  /** A charter member id (`coder-1`): its role, model, agent and worktree fill what the entry leaves out. */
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
  brief?: string;
  briefFile?: string;
}

/**
 * The entry with the charter member's values filled in (what the entry says wins): label, role, kind, model,
 * agent, worktree, and the member's base context put at the top of its brief. A retired member comes back with
 * its `resume` (its brief is not typed again). The communicator's brief ends with the destinations it may post to, or says it only drafts. Any entry of a project with a charter gets the charter's approval
 * mode. Throws for a member the charter does not list.
 */
export function expandMember<T extends MemberSpec>(entry: T, project?: Project): T {
  const charter = project?.charter;
  if (!entry.member) return charter ? { ...entry, approval: entry.approval ?? charter.approval } : entry;
  if (!charter) throw new Error(`member "${entry.member}" needs a project created with a team (create_project team), and projectId.`);
  const member = charter.members.find(m => m.id === entry.member);
  if (!member) throw new Error(`Unknown team member "${entry.member}". The team ${charter.template} has: ${charter.members.map(m => m.id).join(', ')}.`);

  const resume = member.state === 'retired' ? member.resume : undefined;
  const label = entry.label ?? member.id;
  const role = entry.role ?? member.role;
  const expanded: T = {
    ...entry,
    label,
    role,
    roleKind: entry.roleKind ?? member.kind,
    model: entry.model ?? member.model,
    ...(entry.command ?? member.agent ? { command: entry.command ?? member.agent } : {}),
    worktree: entry.worktree ?? member.worktree,
    approval: entry.approval ?? charter.approval,
    ...(resume ? { resume } : {}),
  };
  // The communicator's brief always says where it may post, or that it may not.
  const destinations = member.kind === 'communicator' ? destinationsBrief(charter.destinations) : undefined;
  if ((member.context || destinations) && !resume) {
    const given = entry.briefFile ? readTextFile(entry.briefFile, 'promptFile') : entry.brief?.trim();
    const parts = given
      ? [member.context, given]
      : [`You are {{label}} on {{projectName}}: {{role}}. Read {{teamFile}} first. ${WORKERS_DONT_ORCHESTRATE}`, member.context];
    expanded.brief = [...parts, destinations].filter(Boolean).join('\n\n');
    expanded.briefFile = undefined;
  }
  return expanded;
}
