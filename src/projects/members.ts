// Finding the members of a project. The orchestrator is a member too, built from the project's own fields.
import { ORCHESTRATOR_LABEL } from '../shared/ids.js';
import type { Member, Project } from './types.js';

export const ORCHESTRATOR_ROLE = 'Plans the work, assigns tasks, answers questions and coordinates the team';

/** Its sessionId is empty while the project has no orchestrator pane. */
function orchestratorOf(project: Project): Member {
  return {
    sessionId: project.orchestratorSessionId ?? '',
    label: ORCHESTRATOR_LABEL,
    kind: 'agent',
    role: ORCHESTRATOR_ROLE,
    agentSessionId: project.orchestratorAgentSessionId,
    addedAt: project.createdAt,
  };
}

/** The orchestrator first, then the registered members. */
export function membersOf(project: Project): Member[] {
  return [orchestratorOf(project), ...project.sessions];
}

export function findMemberByLabel(project: Project, label: string): Member | undefined {
  return label === ORCHESTRATOR_LABEL ? orchestratorOf(project) : project.sessions.find(member => member.label === label);
}

/** A pane that is both the orchestrator and a registered member counts as the orchestrator. */
export function findMemberBySessionId(project: Project, sessionId: string): Member | undefined {
  if (project.orchestratorSessionId === sessionId) return orchestratorOf(project);
  return project.sessions.find(member => member.sessionId === sessionId);
}

/** The registered agent members: workers, not the orchestrator. */
export function workersOf(project: Project): Member[] {
  return project.sessions.filter(member => member.kind === 'agent');
}
