import ProjectStore from '../projects/ProjectStore.js';
import type { Project } from '../projects/types.js';
import { callerSessionId } from '../terminal/caller.js';
import { ORCHESTRATOR_LABEL } from '../shared/ids.js';

/**
 * Works out who is sending a message, so the receiving agent can tell the
 * orchestrator, another team member, and the user apart.
 *
 * The server works out the caller's pane for each call: from ITERM_SESSION_ID
 * when the session runs its own copy of the server (Claude Code), or from the
 * session id opencode sends when one copy serves several sessions (see
 * callerSessionId and opencodeCaller). The sender is looked up from the
 * project registry rather than taken from the caller, so a model can't
 * label its message as coming from someone else. The user types into panes
 * directly, so their messages carry no marker.
 */

export interface SenderMark {
  /** Text put in front of the message, e.g. "[from orchestrator] ". */
  prefix: string;
  /** The sender's name, e.g. "orchestrator" or "p2". */
  sender: string;
}

function findMembership(projects: Project[], sessionId: string): { project: Project; label: string } | undefined {
  for (const project of projects) {
    if (project.orchestratorSessionId === sessionId) return { project, label: ORCHESTRATOR_LABEL };
    const member = project.sessions.find(s => s.sessionId === sessionId);
    if (member) return { project, label: member.label };
  }
  return undefined;
}

/**
 * The marker to put in front of a message to `targetSessionId`, or null if
 * the target isn't an agent in a project (a shell pane must get its text
 * unchanged, or commands would break).
 */
export function senderMarkFor(
  targetSessionId: string,
  store: ProjectStore = new ProjectStore(),
  self: string | undefined = callerSessionId()
): SenderMark | null {
  const projects = store.list();
  const targetProject = projects.find(p => p.sessions.some(s => s.sessionId === targetSessionId && s.kind === 'agent'));
  if (!targetProject) return null;

  // Prefer the sender's role in the target's own project.
  let sender = 'unregistered session';
  if (self) {
    if (targetProject.orchestratorSessionId === self) {
      sender = ORCHESTRATOR_LABEL;
    } else {
      const member = targetProject.sessions.find(s => s.sessionId === self);
      if (member) {
        sender = member.label;
      } else {
        const elsewhere = findMembership(projects, self);
        if (elsewhere) sender = `${elsewhere.label} of project ${elsewhere.project.id}`;
      }
    }
  }
  return { sender, prefix: `[from ${sender}] ` };
}

/** Puts the sender marker in front of `text`, unless it is already there. */
export function markMessage(text: string, mark: SenderMark | null): string {
  if (!mark || text === '') return text;
  if (text.startsWith(mark.prefix.trim())) return text;
  return mark.prefix + text;
}
